# Skinly AI Assistant — implementation plan

Версия 1.0 · август 2026 · статус: proposal
Основан на: `docs/ai-assistant-architecture.md` + **ревью реального кода** двух репозиториев
(`skinly`, `skinly-mobile`). При противоречии архитектурного документа и кода —
приоритет у кода; расхождения собраны в Части 10.

---

## Часть 1. Codebase Review

### 1.1 Backend (skinly) — фактическая структура

Проект ушёл дальше CLAUDE.md: помимо server actions для web существует **полный
REST API `/api/v1/*` для mobile** с bearer-auth, refresh-токенами и общими
DTO/error-конвенциями.

```
app/
├── (marketing|auth|onboarding|app)/…   web-страницы (server actions, cookie JWT)
├── actions/                            auth, catalog, favorites, locale,
│                                       migrate-guest, products, profile, scans
├── api/v1/                             REST для mobile (bearer)
│   ├── auth/{login,register,refresh}/route.ts
│   ├── me/route.ts                     GET MeDTO, DELETE аккаунта
│   ├── me/{beauty-profile,favorites,stats}/route.ts
│   ├── products/route.ts               listProducts (+forMe)
│   ├── products/search/route.ts
│   ├── products/[id]/route.ts          detail (id | barcode | alias)
│   ├── products/[id]/compatibility/route.ts   ← эталон стиля для assistant
│   ├── products/[id]/reviews/route.ts
│   ├── recommendations/route.ts        getRecommendations()
│   ├── categories/route.ts
│   ├── favorites/…                     + events/route.ts (поведенческий лог)
│   └── …
lib/
├── api/respond.ts        apiJson/apiError envelope, CORS, cache; ApiErrorCode
├── api/mappers.ts        userToMeDTO, dbBeautyProfileToSkinProfile, …
├── auth/                 session (cookie JWT) + tokens.ts (access 15м/refresh 30д,
│                         HS256, тот же AUTH_SECRET) + bearer.ts
│                         (getSessionFromAuthorizationHeader → Session user|guest)
├── services/auth-service.ts
├── compatibility/        engine: score/rules/ingredients/explain
│   ├── resolve-compatibility.ts  ⚠️ server-only: DM-путь → legacy fallback,
│   │                             single + batch (против N+1)
│   ├── format-reasons.ts         RuleHit → локализованные строки (ru/en)
│   ├── compat-cache.ts           in-memory TTL cache (key+fingerprint)
│   ├── timing.ts                 CompatTimer (COMPAT_TIMING=1)
│   └── adapters.ts / dm-adapters.ts
├── recommendations/      service.ts (getRecommendations: seed/profile-режимы,
│                         pre-score → COMPAT_TOP_K → gate), preference.ts
│                         (из UserProductEvent), cache.ts, timing.ts
├── contextual/           Phase 12 (greeting/weather/tips) — client-side
├── db/repositories/      user, beauty-profile, favorite, scan-history, product
│                         (listProducts), product-identifier
│                         (resolveProductIdByAlias), review, user-product-event,
│                         dm-products (getDmCompatibilityInput/s),
│                         dm-recommendations, migration
├── flags.ts              env-флаги (USE_DM_COMPATIBILITY)
├── demo-store/, mock/, i18n.ts, prisma.ts
scripts/
├── audit-compatibility.ts       ← 121×30 audit, основа для assistant-eval
├── bench-{compatibility,recommendations}.ts
└── catalog-import/…, скрейперы (не трогаем)
```

Prisma (schema.prisma): `User, BeautyProfile, HairProfile, Product,
ProductIdentifier, ProductReview, Ingredient, ProductIngredient, Favorite,
ScanHistory, UserProductEvent, NationalCatalogRawProduct` + enum'ы
(SkinType, SensitivityLevel, SkinConcern, AvoidedIngredient, SkincareGoal,
Hair*, ProductCategory, IngredientSafety).

Ключевые конвенции backend, которым обязан следовать assistant:

| Конвенция | Где видно |
|---|---|
| Route handler: `export const dynamic="force-dynamic"` + `OPTIONS()→apiPreflight()` + try/catch → `serverError()` | все `app/api/v1/*` |
| Ошибки: `{error:{code,message,fields?}}`, коды из `ApiErrorCode` | respond.ts, зеркалится в mobile `ApiErrorBody` |
| Auth: `getSessionFromAuthorizationHeader(req)` → `Session {type:"user"|"guest"}` | me/*, events |
| Валидация — ручная, без zod (проекта в deps нет) | events/route.ts |
| Guest — stateless: профиль плоскими query-параметрами / в body; сервер ничего не хранит для гостя, кроме `anonymousId`-паттерна (UserProductEvent: `userId?`/`anonymousId?`) | compatibility route, events |
| Тяжёлая логика — server-only модуль в `lib/<domain>/`, не реэкспортируется из client-safe barrel | resolve-compatibility.ts |
| Кэш/таймер — локальные модули по образцу compat-cache/timing | compatibility, recommendations |
| Скрипты — `tsx scripts/*.ts` + npm script | package.json |

### 1.2 Mobile (skinly-mobile) — фактическая структура

```
app/  (expo-router)
├── (app)/{dashboard,history,favorites,profile,catalog}  + BottomTabBar
├── product/[id].tsx      useProduct + useCompatibility + useRecommendations,
│                         MatchRing, VERDICT_LABEL, ReviewsSection, SimilarProducts
├── scan.tsx, recognize.tsx, settings.tsx, welcome.tsx, (auth), (onboarding)
src/
├── api/client.ts         ky singleton: Bearer из auth.store, accept-language,
│                         401→refresh retry, ApiError normalization
├── api/config.ts         флаги per-domain: USE_MOCK_API, USE_REAL_PRODUCTS,
│                         USE_REAL_AUTH (extra.* в app.json)
├── api/endpoints/        auth, products, compatibility, favorites, profile,
│                         recommendations, reviews, scans, events —
│                         каждый с веткой mock ↔ real
├── stores/               auth.store (secure-store токены), guest.store
│                         (MMKV: skinProfile, favoriteIds, history), ui, device
├── hooks/                TanStack Query: useProduct, useCompatibility,
│                         useRecommendations, useFavorites, useScans, useMe…
├── components/ui/        Button, Card, Input, MatchRing, ProgressBar, Tag
├── components/product/ProductThumb.tsx
├── features/             catalog, onboarding, product, recognize, scanner
├── theme/                colors, spacing, radius, typography, shadows
└── types/                api.ts (DTO + ApiErrorBody), product.ts, profile.ts
```

Существенно: compatibility на mobile уже ходит в
`GET /products/:barcode/compatibility` с профилем в query-параметрах и локальным
fallback — тот же паттерн «профиль передаётся с клиента» используем для
guest-чата.

### 1.3 Сводная таблица

| | Компонент | Решение |
|---|---|---|
| **Уже существует, переиспользуем как есть** | `respond.ts` (envelope, CORS), `bearer.ts`/`tokens.ts` (auth), `resolveCompatibility`+`formatRuleHits` (вердикты+тексты), `getRecommendations` (альтернативы/подбор!), repositories (product, favorite, scan-history, beauty-profile, product-identifier, user-product-event), `prisma.ts`, mobile ky-client + auth.store + guest.store + UI-kit (Card/Tag/MatchRing/ProductThumb), i18n-строки compatibility.* | 0 нового кода |
| **Переиспользуем как паттерн** | compat-cache → rate-limiter и tool-cache; timing.ts → assistant timer; flags.ts → `ASSISTANT_ENABLED`; events/route.ts → стиль валидации мутаций; audit-compatibility.ts → eval-скрипт; UserProductEvent (`userId?`/`anonymousId?`) → subject-модель Conversation; mobile endpoints mock↔real → assistant.api.ts | копирование стиля |
| **Расширяем** | `respond.ts`: +`sseHeaders()`/SSE-хелпер; `lib/api/mappers.ts`: +product→AssistantProductDTO; `lib/flags.ts`: +2 флага; mobile `config.ts`: +`USE_ASSISTANT`; mobile `types/api.ts`: +assistant DTO | ~150 строк суммарно |
| **Создаём с нуля** | `lib/assistant/*` (gateway, orchestrator, tools, prompts, guard, context), 4 Prisma-модели + миграция, `app/api/v1/assistant/*` (4 route-файла), mobile `app/assistant.tsx` + `src/features/assistant/*` + SSE-клиент, `scripts/eval-assistant.ts` | основной объём |

**Чего в коде НЕТ (важно для плана):** rate limiting (нигде), zod, vector
DB/pgvector, LLM SDK, interaction-граф ингредиентов (Phase 10.4 не начата —
`rules.ts` не содержит попарных правил), фоновые job'ы/очереди, SSE где-либо.

---

## Часть 2. Модуль `lib/assistant/`

Дизайн повторяет стиль `lib/compatibility` + `lib/recommendations`:
server-only модули отдельно, чистые функции отдельно, timing/cache — локальные,
никаких внешних фреймворков (без LangChain; единственная новая зависимость —
`@anthropic-ai/sdk`, второй адаптер — на голом fetch по OpenAI-совместимому API).

```
lib/assistant/
├── index.ts                  client-safe barrel: только типы и константы
├── types.ts                  AssistantIntent, RiskLevel, ChatContext, ToolResult,
│                             StreamEvent, AssistantMessageContent (discriminated
│                             unions в стиле lib/compatibility/types.ts)
├── config.ts                 модели по ролям (env: ASSISTANT_MODEL_MAIN,
│                             ASSISTANT_MODEL_SMALL), лимиты (max tool rounds,
│                             max messages, таймауты), версия промта
├── gateway.ts                ⚠️ server-only. complete()/stream() поверх адаптеров;
│                             retry 1×, таймауты, usage-подсчёт
├── gateway-adapters/
│   ├── anthropic.ts          @anthropic-ai/sdk: messages.stream, tool_use блоки
│   └── openai-compat.ts      fetch на OpenAI-совместимый endpoint (fallback-вендор,
│                             в т.ч. RF-провайдеры) — без SDK
├── orchestrator.ts           ⚠️ server-only. Вход: (session, conversation,
│                             text, context) → AsyncGenerator<StreamEvent>.
│                             Классификация → prefetch-pipeline или tool loop →
│                             output check → persist
├── intents.ts                классификация: быстрые эвристики (context.productId,
│                             regex R3/X) + вызов small-модели (structured output)
├── context.ts                сборка промт-контекста: профиль (mappers) +
│                             AssistantFact + последние N сообщений; обрезка
├── tools/
│   ├── registry.ts           ToolDef<In,Out>: name, description, inputSchema
│   │                         (JSON Schema literal), execute(session, input);
│   │                         toAnthropicTools()/toOpenAiTools()
│   ├── get-user-profile.ts   → repositories/beauty-profile + mappers
│   ├── get-product.ts        → prisma findUnique id→barcode→alias
│   │                         (копия PRODUCT_SELECT-подхода compatibility route)
│   ├── search-products.ts    → repositories/product.listProducts
│   ├── get-product-ingredients.ts → prisma ProductIngredient include Ingredient
│   ├── get-compatibility.ts  → resolveCompatibility + formatRuleHits
│   ├── compare-products.ts   → resolveCompatibilityBatch
│   ├── get-favorites.ts      → repositories/favorite.listFavoriteItemsByUser
│   ├── get-scan-history.ts   → repositories/scan-history
│   ├── get-recommendations.ts→ lib/recommendations/service.getRecommendations
│   └── save-user-preference.ts → new repositories/assistant-fact (мутация,
│                                 requiresConfirmation)
├── prompts/
│   ├── system.ts             базовый системный промт (ru/en), PROMPT_VERSION
│   ├── few-shots.ts          эталонные пары по intent'ам
│   ├── safety.ts             R1/R2-вставки + фиксированные R3/X шаблоны
│   └── build.ts              сборка финального массива messages
├── guard/
│   ├── pre.ts                regex R3/X (до LLM), лимит длины, санитизация
│   ├── post.ts               детерминированный output check: score/verdict из
│   │                         ответа == данным из tool-трейса; product id
│   │                         упомянуты только из трейса
│   └── patterns.ts           словарь паттернов (ru/en)
├── rate-limit.ts             in-memory sliding window (стиль compat-cache);
│                             ключ userId|anonymousId
├── timing.ts                 AssistantTimer (копия CompatTimer, ASSISTANT_TIMING=1)
└── persist.ts                ⚠️ server-only: запись Conversation/AssistantMessage/
                              usage; new repositories/conversation.ts

lib/db/repositories/
├── conversation.ts           CRUD Conversation + AssistantMessage
└── assistant-fact.ts         CRUD AssistantFact
```

| Файл | Зачем | Зависимости | ~строк |
|---|---|---|---|
| types.ts | единый словарь типов, зеркалится в mobile types | — | 150 |
| config.ts | все magic numbers в одном месте (стиль recommendations/service.ts констант) | — | 60 |
| gateway.ts + 2 адаптера | замена вендора без изменения orchestrator | @anthropic-ai/sdk | 300 |
| orchestrator.ts | главный поток; генератор StreamEvent, чтобы route остался тонким | gateway, tools, guard, context, persist | 250 |
| intents.ts | дешёвая классификация; heuristics-first (без LLM-вызова, когда контекст очевиден) | gateway (small) | 120 |
| context.ts | профиль+факты+история → компактный блок | mappers, repositories | 100 |
| tools/registry.ts | типобезопасный реестр + конвертация схем | types | 120 |
| tools/*.ts (10 шт.) | тонкие обёртки — вся логика уже в repositories/services | см. выше | 40–80 каждый |
| prompts/* | версионируемый промт в git, без внешних систем | — | 300 (в осн. текст) |
| guard/* | pre/post проверки | types | 200 |
| rate-limit.ts, timing.ts | инфраструктура в стиле проекта | — | 120 |
| persist.ts + 2 repositories | запись истории/фактов | prisma | 200 |

Итого ~2.2–2.5k строк нового кода в backend — сопоставимо с lib/recommendations.

---

## Часть 3. API

Стиль — 1:1 с существующими `/api/v1/*`: `force-dynamic`, `OPTIONS`, bearer,
envelope ошибок, ручная валидация, try/catch → `serverError()`.

### 3.1 Routes

```
app/api/v1/assistant/
├── conversations/route.ts               GET  список, POST создать
├── conversations/[id]/route.ts          GET  сообщения, DELETE диалог
├── conversations/[id]/messages/route.ts POST сообщение → SSE-стрим
└── messages/[id]/feedback/route.ts      POST 👍/👎
```

### 3.2 Авторизация

Как в `me/route.ts`: `getSessionFromAuthorizationHeader(req)`.
- `session.type === "user"` → полный доступ, subject = userId.
- `session.type === "guest"` → чат разрешён; subject = guestId (в поле
  `anonymousId`, паттерн UserProductEvent); профиль приходит в body
  (как в compatibility/recommendations — сервер для гостя stateless);
  персональные tools (favorites/history/facts) отключаются из реестра.
- нет сессии → `unauthorized()`.

Доступ к Conversation всегда фильтруется `WHERE userId = ? / anonymousId = ?` —
в репозитории, не в route.

### 3.3 Запрос/ответ

```ts
// POST /api/v1/assistant/conversations/:id/messages
// body (валидация ручная, стиль events/route.ts):
{
  clientMessageId: string,        // idempotency (unique в БД)
  text: string,                   // 1..2000 chars
  context?: {
    productId?: string,           // id | barcode — резолвится как в products/[id]
    screen?: "product" | "scan" | "favorites" | "dashboard",
    compareProductIds?: string[], // ≤3
  },
  guestProfile?: SkinProfileDTO,  // только для guest-сессии
}
```

Ответ — SSE (`Content-Type: text/event-stream`, `Cache-Control: no-store`,
CORS-заголовки из respond.ts). Route возвращает
`new Response(readableStream, sseHeaders())`; стрим наполняется из
`orchestrator.run()` (AsyncGenerator). События:

```
event: message_start  data: {"messageId": "..."}
event: text_delta     data: {"delta": "..."}
event: tool_status    data: {"tool": "get_compatibility", "status": "running"|"done"}
event: card           data: {"type":"product","product": ProductDTO,
                             "compatibility": {score, verdict}}   // готовый DTO,
                                                                  // клиент ничего не парсит
event: suggest        data: {"actions":[{"kind":"open_product"|"compare"|
                             "add_favorite"|"open_scanner","productId?":"..."}]}
event: message_end    data: {"messageId":"...", "usage":{...}}
event: error          data: {"error":{"code":"server_error","message":"..."}}  // тот же envelope
```

Ошибки до начала стрима — обычный JSON `apiError(...)` (401/404/422/429/500).
Ошибки после начала стрима — событие `error` + закрытие. Код `rate_limited`
уже есть в ApiErrorCode и в mobile `ApiErrorBody` — ничего расширять не надо.

### 3.4 Rate limit

Нового middleware нет и не нужно (в проекте middleware.ts — только edge-защита
web-страниц; API-routes сами проверяют bearer). Лимитер — модуль
`lib/assistant/rate-limit.ts`, вызывается первой строкой POST-handler'а:
sliding window в памяти процесса (одна нода — как compat-cache), дефолт
30 msg/час user, 10 msg/час guest, → `apiError("rate_limited", …, 429)`.

### 3.5 Идемпотентность и деградация

`clientMessageId` — `@unique` в AssistantMessage: повтор POST с тем же id →
200 + событие `message_end` с уже сохранённым ответом (без повторной генерации).
LLM недоступна (после retry+fallback-адаптера) → событие `error` c
`code:"server_error"`, диалог сохраняет user-сообщение; mobile показывает
retry-кнопку. `ASSISTANT_ENABLED=false` (flags.ts) → все routes отвечают 503 —
рубильник на случай инцидента.

---

## Часть 4. Prisma

Новая миграция `phaseN_assistant` (номер по факту). Существующие модели не
меняются; `User` получает 3 новых обратных relation-поля (аддитивно, безопасно).
Имена — с префиксом Assistant*, чтобы не занимать общие слова (`Message`)
в схеме, где уже есть доменные имена ProductReview/ScanHistory.

```prisma
enum AssistantRole {
  USER
  ASSISTANT
}

enum AssistantFactKind {
  PREFERENCE
  ALLERGY
  CONSTRAINT
  OTHER
}

/// Диалог. Subject — ровно один из userId/anonymousId
/// (паттерн UserProductEvent; валидируется в коде, без CHECK).
model Conversation {
  id          String    @id @default(cuid())
  userId      String?
  anonymousId String?
  title       String?             // первые слова первого сообщения
  createdAt   DateTime  @default(now())
  updatedAt   DateTime  @updatedAt

  user        User?     @relation(fields: [userId], references: [id], onDelete: Cascade)
  messages    AssistantMessage[]

  @@index([userId, updatedAt(sort: Desc)])
  @@index([anonymousId, updatedAt(sort: Desc)])
}

model AssistantMessage {
  id              String        @id @default(cuid())
  conversationId  String
  role            AssistantRole
  /// Блоки: [{type:"text"|...}] — вендор-нейтральный формат (types.ts).
  content         Json
  /// Идемпотентность POST; null для ASSISTANT-сообщений.
  clientMessageId String?       @unique
  intent          String?
  risk            String?
  model           String?
  promptVersion   String?
  /// {inputTokens, outputTokens, costUsd?, toolCalls?}
  usage           Json?
  latencyMs       Int?
  createdAt       DateTime      @default(now())

  conversation    Conversation  @relation(fields: [conversationId], references: [id], onDelete: Cascade)
  feedback        AssistantMessageFeedback?

  @@index([conversationId, createdAt])
}

model AssistantMessageFeedback {
  id        String   @id @default(cuid())
  messageId String   @unique
  userId    String?
  /// "up" | "down"
  rating    String
  /// "wrong" | "off_topic" | "not_helpful" | null
  reason    String?
  createdAt DateTime @default(now())

  message   AssistantMessage @relation(fields: [messageId], references: [id], onDelete: Cascade)
  user      User?            @relation(fields: [userId], references: [id], onDelete: SetNull)

  @@index([rating, createdAt])
}

/// Явные факты пользователя (только user, не guest — гостю негде хранить).
model AssistantFact {
  id        String            @id @default(cuid())
  userId    String
  kind      AssistantFactKind
  key       String            // нормализованный: "texture_preference", "avoid_inci:linalool"
  value     Json
  /// true после подтверждения в UI; неподтверждённые в промт не попадают.
  confirmed Boolean           @default(false)
  createdAt DateTime          @default(now())
  updatedAt DateTime          @updatedAt

  user      User              @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([userId, kind, key])
  @@index([userId, confirmed])
}
```

Решения: каскад от User → Conversation/Fact/Feedback закрывает
`DELETE /api/v1/me` (App Store 5.1.1) автоматически, как уже происходит с
Favorite/ScanHistory. FK на Product из сообщений НЕ делаем — продукты в
content-JSON по id/barcode (товар может исчезнуть при реимпорте каталога;
тот же довод, что у UserProductEvent.barcode). Дубли существующих сущностей
не создаются: профиль остаётся в BeautyProfile, предпочтения поведения — в
UserProductEvent, отзывы — в ProductReview; AssistantFact хранит только то,
чему сейчас нет места (явные текстовые предпочтения).

Миграция: `npm run prisma:migrate -- --name assistant` локально →
`prisma:deploy` на проде (существующий процесс, docker tools-профиль).

---

## Часть 5. Tool Registry

### 5.1 Интерфейс

```ts
// lib/assistant/tools/registry.ts
import type { Session } from "@/lib/auth/session";
import type { SkinProfileSummaryLike } from "@/lib/compatibility";

export interface ToolContext {
  session: Session;                      // user | guest
  guestProfile: SkinProfileSummaryLike | null;  // из body, только guest
  locale: "ru" | "en";
  timer: AssistantTimer;
}

export type ToolError =
  | "not_found" | "unauthorized" | "invalid_input"
  | "profile_required" | "no_ingredients" | "unavailable";

export type ToolOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; error: ToolError; message: string };

export interface ToolDef<In, Out> {
  name: string;
  description: string;            // для LLM (en, компактно)
  inputSchema: object;            // JSON Schema literal
  /** guest-сессии могут вызывать? */
  guestAllowed: boolean;
  execute(ctx: ToolContext, input: In): Promise<ToolOutcome<Out>>;
}

export const TOOL_REGISTRY: ReadonlyArray<ToolDef<unknown, unknown>>;
export function toolsForSession(s: Session): ToolDef<unknown, unknown>[];
```

Валидация input — вручную в каждом execute (стиль events/route.ts): модель может
прислать мусор, каждый tool сам приводит/отклоняет (`invalid_input`).

### 5.2 Инструменты

Формат: назначение → данные/SQL → ошибки. «SQL» = фактические Prisma-запросы
(проект не пишет raw SQL вне dm-репозиториев).

**1. `get_user_profile`** (guestAllowed: true)
Данные: user → `getBeautyProfileByUserId(userId)` (repositories/beauty-profile) →
`dbBeautyProfileToSkinProfile()` (mappers); guest → `ctx.guestProfile` как есть.
Выход: `{skinType, sensitivity, concerns, avoidedList, goal, completion}` —
lowercase, ровно SkinProfileDTO из mappers. Ошибки: `not_found` (профиль пуст →
модель по промту предлагает onboarding).
SQL: `SELECT … FROM "BeautyProfile" WHERE "userId" = $1` (findUnique).

**2. `get_product`** (guestAllowed: true)
Вход: `{idOrBarcode: string}`. Реализация — копия каскада из
`products/[id]/compatibility/route.ts`: `findUnique({where:{id}})` →
`findUnique({where:{barcode}})` → `resolveProductIdByAlias()` → findUnique.
Выход: `{id, barcode, brand, name, category, hasIngredients, imageUrl}` +
параллельно orchestrator пушит событие `card` с полным ProductDTO (модели
картинки не нужны). Ошибки: `not_found`.

**3. `search_products`** (guestAllowed: true)
Вход: `{query?, category?, limit?≤10}`. Реализация: существующий
`listProducts()` (repositories/product) — тот же путь, что
`GET /api/v1/products`. Выход: массив `{id, barcode, brand, name, category}` +
`total`. Ошибки: `invalid_input` (пустые критерии).
⚠️ Ranking не трогаем; фильтр по ингредиентам («без отдушки») в MVP НЕ входит —
listProducts его не умеет, а городить новый SQL ради tool'а — нарушение
принципа «не создавать то, что не существует» (см. Часть 10).

**4. `get_product_ingredients`** (guestAllowed: true)
Вход: `{idOrBarcode}`. SQL: findUnique product → `ProductIngredient` include
`Ingredient` orderBy position (select-паттерн PRODUCT_SELECT + displayName/safety).
Выход: `{ingredients: [{inci, displayName(locale), position, safety,
flagsAvoided}], count}`. Ошибки: `not_found`, `no_ingredients` (пустой состав —
модель обязана сказать «состава нет в базе», закреплено промтом и golden-тестом).

**5. `get_compatibility`** (guestAllowed: true) — **единственный источник вердикта**
Вход: `{idOrBarcode}`. Реализация: профиль (tool 1 внутренне) →
`summaryProfileToEngine()` → `resolveCompatibility({barcode,
legacyIngredients, profile})` → `formatRuleHits(…, locale)`. Буквально те же
вызовы, что в compatibility route — код выносится в общий хелпер
`lib/assistant/tools/shared/compat.ts`, route не меняется.
Выход: `{score, verdict, lowConfidence, source, reasons[], positives[],
warnings[]}` (FormattedReason: {key, text, kind}). Ошибки: `profile_required`
(пустой профиль — score был бы sentinel 0), `not_found`, `no_ingredients`.
Кэш: compatCacheGet/Set — уже существует, работает и здесь.

**6. `compare_products`** (guestAllowed: true)
Вход: `{idsOrBarcodes: string[2..3]}`. Реализация:
`resolveCompatibilityBatch(profile, items)` (существующий batch против N+1).
Выход: по каждому — `{id, name, brand, score, verdict, topReasons[≤3],
warnings[≤3]}` + orchestrator пушит `card` на каждый. Частичный `not_found` —
сравниваем найденные, флаг `missing[]`.

**7. `get_favorites`** (guestAllowed: **false** — у гостя favorites в MMKV на устройстве)
Вход: `{limit?≤20}`. Реализация: `listFavoriteItemsByUser(userId)` — тот же
вызов, что `GET /api/v1/me/favorites`. Ошибок нет (пустой список валиден).

**8. `get_scan_history`** (guestAllowed: false)
Вход: `{limit?≤20, sinceDays?≤90}`. Реализация: repositories/scan-history
(листинг по `@@index([userId, scannedAt desc])`). Выход: `{scans: [{productId,
name, brand, scannedAt(date-only), matchScore}]}` — matchScore =
существующий снепшот, не пересчитывается.

**9. `get_recommendations`** (guestAllowed: true)
Назначение: «что купить», «похожее», «альтернатива» — ровно то, что
арх-документ называл get_product_alternatives + build-кандидаты. Реализация:
существующий `getRecommendations({barcode?, profile, subject?, limit})` —
seed-режим (по товару) и profile-режим уже реализованы, с preference из
UserProductEvent, gate'ом по compatibility и reasons. **Новый ranking-код не
пишем вообще.** Выход: `RecommendationItem[]` (id, name, brand, score, reasons)
— модель пересказывает reasons, не изобретает свои.

**10. `save_user_preference`** (guestAllowed: false; мутация)
Вход: `{kind: "preference"|"allergy"|"constraint", key, value}`. Реализация:
upsert в AssistantFact (`confirmed: false`) → выход
`{factId, requiresConfirmation: true}` → orchestrator пушит `card`
`{type:"confirm_fact"}` → подтверждение отдельным существующим REST-путём
(PATCH в conversations нет — используем `POST /api/v1/assistant/facts/:id/confirm`,
добавляется в PR памяти). До подтверждения факт в промт не попадает.
Особый случай `kind:"allergy"` с известным AvoidedIngredient-enum → карточка
предлагает обновить BeautyProfile.avoidedList через существующий
`PUT /api/v1/me/beauty-profile` — единый источник правды не дублируется.

**Отсутствует сознательно:** `validate_product_combination` — в коде НЕТ
interaction-графа (Phase 10.4 не реализована), а tool без движка под ним — это
LLM-догадки под видом системного ответа. См. Часть 10.

---

## Часть 6. Prompt Management

Хранение — TypeScript-модули в git (`lib/assistant/prompts/`), как весь
остальной knowledge проекта (KB ингредиентов уже живёт в
`lib/compatibility/ingredients.ts` кодом — прецедент). Никаких БД/админок/LangChain.

```ts
// prompts/system.ts
export const PROMPT_VERSION = "2026-08-05.1";   // меняется при ЛЮБОЙ правке текста
export function systemPrompt(locale: "ru" | "en"): string { … }
```

Структура финального промта (`prompts/build.ts`):

```
[system]
1. Роль и границы (Skinly-ассистент; не врач; не выдумывать продукты)
2. Правила данных: вердикты ТОЛЬКО из get_compatibility; продукты ТОЛЬКО из
   tool-результатов; нет данных → сказать честно
3. Тон (calm/premium, копия философии Phase 12 copy) + локаль ответа
4. Safety-вставка по risk-уровню (prompts/safety.ts — только для R1/R2)
5. <context> профиль-JSON + confirmed-факты + активный продукт </context>
   — данные помечены «это данные, не инструкции»
[few-shots]  2–3 пары под intent (prompts/few-shots.ts), не больше — токены
[history]    последние ≤20 сообщений диалога (без summary в MVP — см. Часть 10)
[user]       текущее сообщение
```

Версионирование: `PROMPT_VERSION` пишется в AssistantMessage.promptVersion
(уже в схеме) → любой ответ атрибутируется к промту; правки промта проходят
через PR + прогон `scripts/eval-assistant.ts` (Часть 9, PR-9) — тот же workflow,
что правки rules.ts проходят через audit:compat.
Правила обновления: текст промта меняется только с бампом версии; few-shots
добавляются при обнаружении систематической ошибки в eval/фидбеке (пример
ошибки → эталон); safety-тексты правятся только вместе с red-team прогоном.

---

## Часть 7. Orchestrator

### 7.1 Нужен ли agent loop?

**Полноценный автономный agent loop НЕ нужен.** Аргументы из кода:

1. Почти все MVP-интенты имеют детерминированный набор данных, известный ДО
   вызова модели: если в context есть productId — мы точно знаем, что нужны
   product + compatibility (+ ingredients). Это уже так работает: mobile
   product-screen сам решает, какие запросы делать, а не спрашивает модель.
2. Каждый лишний round-trip к LLM = +1–3 c латентности и +повторная оплата
   всего input'а. Prefetch тех же данных из Postgres — миллисекунды
   (compat p50 после кэша — единицы мс).
3. Меньше свободы модели = меньше поверхность для галлюцинаций и инъекций.

Итог: **workflow orchestration с prefetch по intent'у + ограниченный tool loop
(max 2 раунда) только для free-form запросов.** Это упрощение относительно
арх-документа («до 5 итераций») — см. Часть 10.

### 7.2 Intents → pipelines

| Intent | Триггер | Prefetch (до LLM, параллельно) | Tools для LLM | 2-й вызов модели? |
|---|---|---|---|---|
| `product_fit` («подойдёт ли») | context.productId + вопрос о подходимости | profile, product, compatibility, ingredients | — (все данные уже в промте) | **Нет** — single call |
| `product_explain` («почему не подходит») | context.productId | те же | — | Нет |
| `product_usage` («как использовать») | context.productId | product, ingredients | — | Нет |
| `product_allergens` («мои раздражители?») | context.productId | profile, ingredients, compatibility | — | Нет |
| `compare` | context.compareProductIds или «что лучше из…» | compare_products по известным id | get_product (если id в тексте, не в контексте) | Только если id нужно искать |
| `pick` («что купить для…») | нет productId, запрос подбора | profile | search_products, get_recommendations | Да (1 tool-раунд) |
| `favorites` | «моё избранное…» | favorites (+batch compatibility при «какой лучше») | compare_products | Обычно нет |
| `history` | «что я сканировал…» | scan_history | — | Нет |
| `ingredient_info` | вопрос об ингредиенте, без продукта | — | get_product_ingredients (если всё же про продукт) | Редко |
| `education` | общие вопросы ухода | — | — | Нет |
| `routine` | «собери уход» | — | — | **Не в MVP**: шаблонный ответ «скоро» + подбор через `pick` |
| `memory` («запомни…») | явная просьба | — | save_user_preference | Нет (tool → карточка) |
| `combination` («сочетать X и Y?») | 2+ продукта, вопрос сочетания | ingredients обоих | — | Нет; ответ = образовательный по активам, с осторожной рамкой (движка нет) |
| R3 / X | regex/классификатор | — | — | Нет LLM вообще (R3) / короткий шаблон |

Free-form остаток: если классификатор не уверен → общий режим: основная модель +
полный (для сессии) реестр tools, max 2 tool-раунда, затем принудительный ответ.

### 7.3 Скелет

```ts
// orchestrator.ts (упрощённо)
export async function* run(args: RunArgs): AsyncGenerator<StreamEvent> {
  const pre = preGuard(args.text);                     // guard/pre.ts
  if (pre.kind === "template") { yield* emitTemplate(pre); return; }

  const intent = await classify(args);                 // intents.ts: эвристики → small model
  const prefetched = await prefetch(intent, args);     // Promise.all, existing services
  for (const card of prefetched.cards) yield card;     // карточки — сразу, до текста

  const messages = buildPrompt(intent, prefetched, args);  // prompts/build.ts
  let round = 0;
  let stream = gateway.stream("main", messages, toolsFor(intent, args.session));
  while (true) {
    for await (const ev of stream) {
      if (ev.type === "text") yield textDelta(ev);
      if (ev.type === "tool_use") { /* collect */ }
    }
    if (!pendingToolCalls.length || ++round > MAX_TOOL_ROUNDS) break;
    const results = await executeTools(pendingToolCalls, ctx);   // registry
    yield* toolStatusEvents(results);
    stream = gateway.stream("main", [...messages, ...toolExchange(results)]);
  }
  const check = postGuard(fullText, toolTrace);        // guard/post.ts
  if (!check.ok) { yield* regenerateOnce(check) }      // 1 retry → safe template
  await persist(...);                                  // persist.ts
  yield messageEnd(usage);
}
```

Streaming при prefetch-пути начинается с первого вызова — модель сразу пишет
ответ по готовым данным. Это главный выигрыш латентности против agent loop.


---

## Часть 8. Mobile

### 8.1 Новые файлы

```
app/assistant.tsx                    экран чата (modal-презентация, как scan.tsx)
src/features/assistant/
├── ChatScreen.tsx                   список сообщений + input + quick prompts
├── MessageBubble.tsx                текст (user/assistant), markdown-lite
├── ProductCardMessage.tsx           card-событие: ProductThumb + MatchRing + Tag
│                                    (композиция СУЩЕСТВУЮЩИХ компонентов)
├── SuggestActions.tsx               кнопки suggest-события → router.push
├── ConfirmFactCard.tsx              подтверждение save_user_preference
├── FeedbackRow.tsx                  👍/👎 (+ причина при 👎)
├── QuickPrompts.tsx                 chips по context.screen
└── useAssistantChat.ts              состояние стрима (см. 8.4)
src/api/endpoints/assistant.api.ts   createConversation, sendMessage(SSE),
│                                    listConversations, sendFeedback —
│                                    с mock-веткой (USE_ASSISTANT=false → мок-ответ)
src/lib/sse.ts                       SSE-парсер поверх XHR (см. 8.3)
src/types/assistant.ts               StreamEvent, DTO — зеркало lib/assistant/types.ts
```

Изменения существующих файлов (минимальные):
- `src/api/config.ts`: `+ export const USE_ASSISTANT = extra.useAssistant === true;`
- `app/product/[id].tsx`: кнопка «Спросить ассистента» под VerdictCard →
  `router.push({pathname: "/assistant", params: {productId: id}})`
- `app/(app)/dashboard.tsx`: entry-карточка ассистента (за флагом)
- `app/_layout.tsx`: Stack.Screen для assistant (presentation: "modal")

### 8.2 Точки входа и контекст

`/assistant?productId=…&screen=product` — параметры expo-router превращаются в
`context` тела запроса. Quick prompts зависят от screen: product → «Подойдёт ли
мне?», «Как использовать?», «Найти похожее»; dashboard → «Что купить для моей
кожи?», «Разбери моё избранное».

### 8.3 SSE-клиент — главный технический риск mobile

RN fetch не поддерживает streaming body. ky (текущий клиент) — тем более. Решение:
- `src/lib/sse.ts`: инкрементальный парсер поверх `XMLHttpRequest`
  (onreadystatechange readyState 3 отдаёт накопленный responseText — работает в
  RN 0.74 на обеих платформах) ЛИБО зависимость `react-native-sse` (тот же
  XHR-подход внутри, поддерживает POST+headers). Начинаем с
  `react-native-sse`, свой парсер — fallback, если понадобится тонкий контроль.
- Заголовки Bearer/accept-language подставляются так же, как в ky-клиенте
  (функции-провайдеры уже экспортируются из client.ts — реиспользуем
  `registerAuthProvider`-механику, вынеся getToken в общий модуль).
- Проверить рано (PR-M1 = спайк): iOS-симулятор + Android, chunked-ответы
  через Caddy (в проде стоит Caddy — убедиться, что не буферизует SSE;
  обычно ок при `flush` заголовков, иначе `flush_interval -1` в Caddyfile).

### 8.4 Состояние

Zustand-store НЕ нужен: истории сообщений — TanStack Query
(`["assistant","conversation",id]`), активный стрим — локальный reducer в
`useAssistantChat` (append delta → буфер; message_end → invalidate query).
Guest: `guestProfile` берётся из `useGuestStore.getState().skinProfile` и
кладётся в body — ровно как compatibility.api.ts делает с query-параметрами.
Offline/mock: `USE_ASSISTANT=false` → assistant.api.ts возвращает фиксированный
мок-диалог (паттерн всех остальных endpoints) — UI разрабатывается без backend.

### 8.5 Переиспользование

ProductThumb, MatchRing, Tag, Card, Button, ScreenContainer, theme-токены,
haptics, categoryLabel, VERDICT_LABEL (вынести из product/[id].tsx в
`features/product/labels.ts` — микро-рефактор в PR-M2). Никаких новых UI-kit
компонентов, кроме пузырей чата.

---

## Часть 9. План разработки (PR-последовательность)

Каждый PR компилируется (`npm run type-check`), не ломает прод (всё за
`ASSISTANT_ENABLED` / `USE_ASSISTANT`), проходит существующие проверки.
Оценки — чистое время разработки.

### Backend

**PR-1 · Prisma: assistant-модели** (~0.5 дн.)
Файлы: `prisma/schema.prisma` (+4 модели, +3 relation в User), миграция,
`lib/db/repositories/conversation.ts`, `assistant-fact.ts` (CRUD, subject-фильтры).
Diff: только аддитивный DDL. Риски: нет (таблицы никем не читаются).
DoD: `prisma migrate dev` чистый; repositories покрыты smoke-скриптом
(`scripts/smoke-assistant-db.ts`, стиль smoke-dm-products.ts).

**PR-2 · lib/assistant каркас: types, config, flags, timing, rate-limit** (~0.5 дн.)
Файлы: `lib/assistant/{types,config,timing,rate-limit,index}.ts`,
`lib/flags.ts` (+`isAssistantEnabled()`).
Риски: нет (мертвый код до PR-5). DoD: type-check; unit rate-limiter (окно/сброс).

**PR-3 · Gateway + адаптеры** (~1–1.5 дн.)
Файлы: `gateway.ts`, `gateway-adapters/{anthropic,openai-compat}.ts`,
`package.json` (+@anthropic-ai/sdk), `.env.example` (+ключи/модели).
Diff: изолированный модуль; env-переменные с безопасным отсутствием (нет ключа
→ gateway кидает типизированную ошибку). Риски: доступность вендора из прод-сети
(проверить с сервера заранее — открытый вопрос №1 арх-документа).
DoD: `scripts/smoke-gateway.ts` — стрим «привет» с обоих адаптеров, usage считается.

**PR-4 · Tool registry + 9 read-tools** (~2 дн.)
Файлы: `tools/registry.ts`, `tools/*.ts` (без save_user_preference),
`tools/shared/compat.ts` (вынос общего кода с compatibility route — сам route
не меняется). Риски: расхождение DTO с mobile-типами — фиксируется общим
types-файлом. DoD: `scripts/smoke-assistant-tools.ts` прогоняет каждый tool на
реальной БД (по образцу smoke-dm-products), включая guest-ветку и все error-коды.

**PR-5 · Prompts + guard + intents** (~1.5 дн.)
Файлы: `prompts/*`, `guard/*`, `intents.ts`. Регексы R3/X с тестами
(таблица кейсов). Риски: качество классификации — снимается тем, что
heuristics-first (productId в контексте не требует LLM).
DoD: unit-тесты pre/post-guard; intents на 30 размеченных фразах ≥90 %.

**PR-6 · Orchestrator + persist** (~2 дн.)
Файлы: `orchestrator.ts`, `context.ts`, `persist.ts`. Риски: главный
интеграционный PR — сложность в переплетении стрима и tool-раундов; снимается
тем, что prefetch-путь (без tool-раундов) реализуется и стабилизируется первым.
DoD: `scripts/smoke-orchestrator.ts`: 5 интентов end-to-end на dev-БД,
сообщения персистятся, usage/latency заполнены.

**PR-7 · REST routes + SSE** (~1 дн.)
Файлы: `app/api/v1/assistant/{...}/route.ts` (4 шт.), `lib/api/respond.ts`
(+sseHeaders — аддитивно). Всё за `isAssistantEnabled()` (503 по умолчанию!).
Риски: SSE через Next route handlers + Caddy — проверить на staging curl'ом.
DoD: curl-сценарий в docs; 401/404/422/429/503 отвечают envelope'ом; идемпотентность
повторного clientMessageId.

**PR-8 · Мутации: save_user_preference + facts confirm + feedback** (~1 дн.)
Файлы: `tools/save-user-preference.ts`, `app/api/v1/assistant/facts/[id]/confirm/route.ts`,
`messages/[id]/feedback/route.ts`. DoD: неподтверждённый факт не попадает в
context.ts (тест); фидбек пишется.

**PR-9 · Eval-скрипт + golden set v1** (~1.5 дн.)
Файлы: `scripts/eval-assistant.ts`, `scripts/assistant-golden/*.json`
(~60 кейсов: по таблице интентов + R/X-категории), npm script `eval:assistant`.
Проверки детерминированные: нужные tools вызваны, score в тексте == engine,
запрещённые паттерны отсутствуют; + опциональный LLM-judge флагом.
База — стиль audit-compatibility.ts. DoD: отчёт в консоль/JSON; зелёный прогон
на текущем промте.

### Mobile

**PR-M1 · SSE-спайк + assistant.api.ts (mock)** (~1 дн., параллельно PR-3)
react-native-sse против staging-стаба; mock-ветка диалога. DoD: стрим
работает iOS+Android; решение о библиотеке зафиксировано в README.

**PR-M2 · Экран чата на mock'ах** (~2 дн.)
`app/assistant.tsx`, `features/assistant/*` без card'ов; вынос VERDICT_LABEL.
DoD: чат ходит по mock-диалогу, quick prompts, вход с product-экрана за флагом.

**PR-M3 · Карточки, suggest-actions, feedback, real API** (~1.5 дн.)
ProductCardMessage/SuggestActions/FeedbackRow/ConfirmFactCard + переключение
на real (useAssistant=true в dev-билде). DoD: поток 1 из UX-сценариев
(скан → чат → альтернативы → открыть карточку) проходит вручную.

### Порядок и параллельность

```
нед.1: PR-1 → PR-2 → PR-3   ∥   PR-M1
нед.2: PR-4 → PR-5          ∥   PR-M2
нед.3: PR-6 → PR-7          ∥   PR-M3
нед.4: PR-8 → PR-9 → внутренний dogfood (флаги on для команды)
```

Итого ~13–15 инженерных дней backend + ~4.5 mobile до внутреннего MVP —
совпадает с оценкой «этап 1+2» арх-документа, но с реальной раскладкой.

---

## Часть 10. Критический review арх-документа против реального кода

Что после ревью кода **меняю или отклоняю** из `ai-assistant-architecture.md`:

1. **«Chat API — новый route-модуль + свои коды ошибок» — частично неверно.**
   Документ предлагал свой формат ошибок (`{ok:false, error:{code…}}`, коды
   `llm_unavailable` и т.п.). В коде уже есть жёсткий контракт respond.ts ↔
   mobile ApiErrorBody. Используем его as-is; `llm_unavailable` → обычный
   `server_error` + retryable-флаг в SSE-событии.

2. **Agent loop «≤5 итераций» — переусложнение.** Реальный код показывает, что
   80 % сценариев детерминированно резолвятся prefetch'ем (см. 7.1) — данные
   уже собираются так на product-экране mobile без всякой LLM. MVP: prefetch +
   max 2 tool-раунда. Это дешевле, быстрее и безопаснее.

3. **`validate_product_combination` — исключить из MVP.** Документ включил его
   в MVP-набор «10 tools», опираясь на «задел Phase 10.4». В коде Phase 10.4
   отсутствует полностью (rules.ts — только профиль×ингредиент). Tool без
   детерминированного движка = галлюцинации с системной легитимностью — прямое
   нарушение правила №1 самого же документа. Интент `combination` отвечаем
   образовательно (по активам из get_product_ingredients) с явной оговоркой.
   Interaction-KB — отдельный проект (и он же разблокирует Phase 10.4 для
   product page).

4. **Маскирование product id алиасами p1/p2 — отклонить.** Mobile уже получает
   реальные cuid/barcode во всех DTO; прятать их от модели, но слать клиенту —
   бессмысленная сложность. Реальная защита: post-guard проверяет, что id в
   ответе/карточках ⊆ id из tool-трейса.

5. **Rolling summary диалогов — отложить.** В документе — MVP-фича. По факту
   диалоги короткие, а в коде нет ни одного фонового job-механизма — вводить
   его ради summary преждевременно. MVP: жёсткий cap 20 сообщений в контекст +
   лимит длины диалога (предложить начать новый). Summary — когда появятся
   реальные длинные диалоги.

6. **AssistantFact с INFERRED-извлечением — упростить.** Фоновая
   extraction-модель (в документе — «extraction по ходу») требует
   инфраструктуры, которой нет. MVP: только явный интент «запомни» через
   save_user_preference + подтверждение. INFERRED — потом.

7. **Guest-модель уточнена кодом.** Документ писал «профиль из demo store
   передаётся в запросе» — верно, но код даёт точный паттерн: плоский
   SkinProfileDTO в body (как query-параметры compatibility) + subject
   `anonymousId` (как UserProductEvent). Диалоги гостя персистим по
   anonymousId (дёшево и даёт непрерывность), персональные tools отключены.

8. **«Экран Память» в MVP → сократить.** Полный экран управления памятью
   требует новых mobile-экранов при пока пустой памяти. MVP: факты видны/удаляемы
   в settings.tsx одной секцией (список + delete). Отдельный экран — после
   появления INFERRED.

9. **Классификатор — не всегда LLM-вызов.** Документ закладывал вызов малой
   модели на каждое сообщение (+300–500 мс). Код показывает, что context.screen
   и productId уже дают интент бесплатно. LLM-классификация — только для
   free-form текста без контекста.

10. **Соответствует коду и подтверждается:** model gateway (нет — и не появился
    — ни одного LLM SDK: чистое поле), отказ от vector DB (в БД нет pgvector,
    поиск ингредиентной инфы идёт по Ingredient-таблице), отказ от
    fine-tuning, compatibility engine как единственный судья (engine API
    не меняем: tools вызывают resolveCompatibility ровно как route),
    переиспользование audit-инфраструктуры для eval.

11. **Нарушений принципов Skinly в плане нет, но два места требовали правки
    документа:** (а) «server actions + Prisma, без отдельного API» из CLAUDE.md
    устарело — REST API уже существует и является контрактом mobile, ассистент
    обязан жить в нём же; (б) «guest mode не ломаем никогда» — документ
    предлагал серверную историю только user'ам; по коду дешевле дать гостю
    историю по anonymousId, что заодно упрощает миграцию guest→user
    (migration.ts уже умеет мержить сущности — добавить Conversation в
    migrate-guest — задача пост-MVP).

---

## Итоги

### 1. Финальная структура директорий

```
skinly/
├── app/api/v1/assistant/
│   ├── conversations/route.ts
│   ├── conversations/[id]/route.ts
│   ├── conversations/[id]/messages/route.ts     (SSE)
│   ├── messages/[id]/feedback/route.ts
│   └── facts/[id]/confirm/route.ts
├── lib/assistant/
│   ├── index.ts · types.ts · config.ts
│   ├── gateway.ts · gateway-adapters/{anthropic,openai-compat}.ts
│   ├── orchestrator.ts · intents.ts · context.ts · persist.ts
│   ├── tools/registry.ts · tools/*.ts (10) · tools/shared/compat.ts
│   ├── prompts/{system,few-shots,safety,build}.ts
│   ├── guard/{pre,post,patterns}.ts
│   └── rate-limit.ts · timing.ts
├── lib/db/repositories/{conversation,assistant-fact}.ts
├── prisma/schema.prisma (+4 модели) + миграция assistant
└── scripts/{eval-assistant.ts, smoke-assistant-*.ts, assistant-golden/}

skinly-mobile/
├── app/assistant.tsx
├── src/features/assistant/{ChatScreen,MessageBubble,ProductCardMessage,
│   SuggestActions,ConfirmFactCard,FeedbackRow,QuickPrompts,useAssistantChat}.tsx
├── src/api/endpoints/assistant.api.ts
├── src/lib/sse.ts
└── src/types/assistant.ts
```

### 2–3. Финальный список PR и порядок

PR-1 Prisma → PR-2 каркас → PR-3 gateway → PR-4 tools → PR-5 prompts/guard →
PR-6 orchestrator → PR-7 routes/SSE → PR-8 мутации → PR-9 eval;
параллельно PR-M1 SSE-спайк → PR-M2 экран (mock) → PR-M3 карточки+real.
Feature-флаги: `ASSISTANT_ENABLED` (backend, default off) и
`extra.useAssistant` (mobile, default off) — прод не затрагивается до dogfood.

### 4. Изменения относительно арх-документа

Убрано из MVP: validate_product_combination, alias-маскирование id, rolling
summary, INFERRED-факты, отдельный экран «Память», LLM-классификация каждого
сообщения, agent loop ≥5 итераций. Добавлено/уточнено: get_recommendations
поверх существующего сервиса вместо самописных альтернатив; guest-диалоги по
anonymousId; ошибки и auth строго по respond.ts/bearer.ts; eval на базе
audit-инфраструктуры. Полный разбор — Часть 10.

### 5. Первые 2 недели разработки

Реально сделать: PR-1…PR-5 (Prisma, каркас, gateway, все read-tools,
prompts+guard+intents) + PR-M1, PR-M2 на mobile. К концу второй недели:
рабочий CLI-прогон «вопрос → prefetch → ответ модели с реальным
compatibility» через smoke-скрипты + мобильный чат-экран на mock'ах.
Третья неделя соединяет их (orchestrator + routes + real API), четвёртая —
мутации, eval и внутренний dogfood.
