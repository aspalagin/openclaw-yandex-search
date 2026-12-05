/**
 * Yandex Search API v2.
 *
 * Отложенный режим (основной): POST https://searchapi.api.cloud.yandex.net/v2/web/searchAsync → id операции,
 * затем GET https://operation.api.cloud.yandex.net/operations/{id} до done=true.
 * Результат — base64-XML (<yandexsearch>) в response.rawData.
 *
 * Синхронный режим: POST https://searchapi.api.cloud.yandex.net/v2/web/search с тем же телом,
 * rawData приходит сразу. По тарифу Yandex Search API синхронный запрос примерно в 16 раз дороже
 * отложенного (пример расчёта в документации: 250 000 синхронных = 122 000 ₽, 50 000 отложенных = 1 525 ₽),
 * поэтому по умолчанию (`mode: "auto"`) он используется только как запасной путь, когда searchAsync
 * отвергает запрос на старте кодами 429 («rate limit exceeded») или 501 («unknown service»):
 * с октября 2026 отложенный сервис подолгу отвечает так на каждый запрос, а синхронный работает.
 *
 * Квота синхронного метода — один запрос в секунду на каталог, поэтому каждый синхронный POST (и в режиме sync,
 * и запасной из auto) сначала занимает слот в очереди каталога (rate-limit.ts); на HTTP 429 — одна повторная попытка.
 */

import { XMLParser } from "fast-xml-parser";
import { acquireYandexSyncSlot } from "./rate-limit.js";
import type { EngineSearchParams, FetchLike, PluginLogger, SearchRow } from "./types.js";
import {
  EngineError,
  errorMessage,
  hostnameOf,
  isHttpUrl,
  readResponseText,
  silentLogger,
  sleep,
  stripMarkup,
  toEngineError,
  toIsoDate,
  truncate,
  withTimeout,
} from "./util.js";

export const YANDEX_SEARCH_ASYNC_URL = "https://searchapi.api.cloud.yandex.net/v2/web/searchAsync";
export const YANDEX_SEARCH_SYNC_URL = "https://searchapi.api.cloud.yandex.net/v2/web/search";
export const YANDEX_OPERATIONS_URL = "https://operation.api.cloud.yandex.net/operations/";

/**
 * Режим обращения к API:
 *  - auto  — searchAsync; если он отвергнут на старте кодом из YANDEX_SYNC_FALLBACK_STATUSES, повтор синхронным запросом;
 *  - async — только отложенный режим (поведение до 0.2.3);
 *  - sync  — только синхронный запрос (дороже, зато без опроса операции).
 */
export type YandexMode = "auto" | "async" | "sync";
export const YANDEX_MODES: readonly YandexMode[] = ["auto", "async", "sync"];
export const YANDEX_DEFAULT_MODE: YandexMode = "auto";
/** HTTP-статусы запуска searchAsync, после которых в режиме auto запрос повторяется синхронно. */
export const YANDEX_SYNC_FALLBACK_STATUSES: ReadonlySet<number> = new Set([429, 501]);

export function resolveYandexMode(value: unknown): YandexMode {
  const code = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (YANDEX_MODES as readonly string[]).includes(code) ? (code as YandexMode) : YANDEX_DEFAULT_MODE;
}

/** Интервал между синхронными запросами одного каталога: квота — 1 запрос в секунду, 100 мс запаса. 0 отключает очередь. */
export const YANDEX_SYNC_MIN_INTERVAL_MS = 1100;
/** Сколько синхронный запрос согласен ждать своей очереди; дольше — отказ без обращения к API. */
export const YANDEX_SYNC_MAX_QUEUE_WAIT_MS = 15000;

export interface YandexSyncLimits {
  syncMinIntervalMs: number;
  syncMaxQueueWaitMs: number;
}

function nonNegativeMs(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** Настройки очереди синхронных запросов; всё, кроме неотрицательных чисел, заменяется значениями по умолчанию. */
export function resolveYandexSyncLimits(raw: { syncMinIntervalMs?: unknown; syncMaxQueueWaitMs?: unknown } = {}): YandexSyncLimits {
  return {
    syncMinIntervalMs: nonNegativeMs(raw.syncMinIntervalMs, YANDEX_SYNC_MIN_INTERVAL_MS),
    syncMaxQueueWaitMs: nonNegativeMs(raw.syncMaxQueueWaitMs, YANDEX_SYNC_MAX_QUEUE_WAIT_MS),
  };
}
/** Первый опрос операции: по замерам Яндекс обычно готов уже через доли секунды. */
export const YANDEX_POLL_INITIAL_DELAY_MS = 300;
export const YANDEX_POLL_INTERVAL_MS = 500;
/** Ограничение API на длину queryText. */
export const YANDEX_MAX_QUERY_LENGTH = 400;
/** Код «Искомая комбинация слов нигде не встречается»: это пустая выдача, а не сбой. */
export const YANDEX_NO_RESULTS_ERROR_CODE = "15";
const MOSCOW_REGION_ID = "213";

export type YandexSearchType =
  | "SEARCH_TYPE_RU"
  | "SEARCH_TYPE_TR"
  | "SEARCH_TYPE_COM"
  | "SEARCH_TYPE_KK"
  | "SEARCH_TYPE_BE"
  | "SEARCH_TYPE_UZ";

export type YandexLocalization =
  | "LOCALIZATION_RU"
  | "LOCALIZATION_UK"
  | "LOCALIZATION_BE"
  | "LOCALIZATION_KK"
  | "LOCALIZATION_TR"
  | "LOCALIZATION_EN";

/** Периоды, которые поддерживает поле `period` Search API v2. */
export type YandexPeriod = "PERIOD_DAY" | "PERIOD_2_WEEKS" | "PERIOD_MONTH";

const COUNTRY_TO_SEARCH_TYPE: Record<string, YandexSearchType> = {
  RU: "SEARCH_TYPE_RU",
  TR: "SEARCH_TYPE_TR",
  KZ: "SEARCH_TYPE_KK",
  BY: "SEARCH_TYPE_BE",
  UZ: "SEARCH_TYPE_UZ",
};

const LANGUAGE_TO_LOCALIZATION: Record<string, YandexLocalization> = {
  ru: "LOCALIZATION_RU",
  uk: "LOCALIZATION_UK",
  be: "LOCALIZATION_BE",
  kk: "LOCALIZATION_KK",
  tr: "LOCALIZATION_TR",
  en: "LOCALIZATION_EN",
};

const SEARCH_TYPE_DEFAULT_LOCALIZATION: Record<YandexSearchType, YandexLocalization> = {
  SEARCH_TYPE_RU: "LOCALIZATION_RU",
  SEARCH_TYPE_TR: "LOCALIZATION_TR",
  SEARCH_TYPE_COM: "LOCALIZATION_EN",
  SEARCH_TYPE_KK: "LOCALIZATION_KK",
  SEARCH_TYPE_BE: "LOCALIZATION_BE",
  SEARCH_TYPE_UZ: "LOCALIZATION_RU",
};

/** Страна → домен поиска. RU/TR/KZ/BY/UZ имеют свои домены, остальные (и ALL) идут на yandex.com. */
export function resolveYandexSearchType(country?: string): YandexSearchType {
  const code = country?.trim().toUpperCase();
  if (!code) {
    return "SEARCH_TYPE_RU";
  }
  return COUNTRY_TO_SEARCH_TYPE[code] ?? "SEARCH_TYPE_COM";
}

export function resolveYandexLocalization(language: string | undefined, searchType: YandexSearchType): YandexLocalization {
  const code = language?.trim().toLowerCase().split(/[-_]/)[0];
  return (code && LANGUAGE_TO_LOCALIZATION[code]) || SEARCH_TYPE_DEFAULT_LOCALIZATION[searchType];
}

export interface YandexPeriodDecision {
  period?: YandexPeriod;
  /** exact — фильтр совпадает с запросом; superset — шире запроса; none — выразить нельзя. */
  coverage: "exact" | "superset" | "none";
  note?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Яндекс фильтрует по дате только грубыми периодами (сутки, 2 недели, месяц).
 * Подбирает ближайший период, накрывающий запрошенный диапазон.
 */
export function resolveYandexPeriod(filters: {
  freshness?: string;
  dateAfter?: string;
  dateBefore?: string;
  now?: Date;
}): YandexPeriodDecision {
  const now = filters.now ?? new Date();
  if (filters.freshness) {
    switch (filters.freshness) {
      case "pd":
        return { period: "PERIOD_DAY", coverage: "exact" };
      case "pw":
        return { period: "PERIOD_2_WEEKS", coverage: "superset", note: "неделя расширена до 2 недель" };
      case "pm":
        return { period: "PERIOD_MONTH", coverage: "exact" };
      default:
        return { coverage: "none", note: `свежесть «${filters.freshness}» шире месяца` };
    }
  }
  if (!filters.dateAfter && !filters.dateBefore) {
    return { coverage: "exact" };
  }
  const today = now.toISOString().slice(0, 10);
  if (filters.dateBefore && filters.dateBefore < today) {
    return { coverage: "none", note: "верхняя граница даты в прошлом" };
  }
  if (!filters.dateAfter) {
    return { coverage: "exact" };
  }
  const after = Date.parse(`${filters.dateAfter}T00:00:00Z`);
  if (!Number.isFinite(after)) {
    return { coverage: "none", note: "нижняя граница даты не распознана" };
  }
  const days = (now.getTime() - after) / DAY_MS;
  if (days <= 1) {
    return { period: "PERIOD_DAY", coverage: "superset" };
  }
  if (days <= 14) {
    return { period: "PERIOD_2_WEEKS", coverage: "superset" };
  }
  if (days <= 31) {
    return { period: "PERIOD_MONTH", coverage: "superset" };
  }
  return { coverage: "none", note: "нижняя граница даты старше месяца" };
}

export interface YandexRequestOptions {
  query: string;
  count: number;
  folderId: string;
  searchType: YandexSearchType;
  localization: YandexLocalization;
  period?: YandexPeriod;
}

/** Тело запроса WebSearch.Search / WebSearch.SearchAsync (поля по справочнику API v2, у обоих методов одинаковые). */
export function buildYandexRequestBody(options: YandexRequestOptions): Record<string, unknown> {
  const queryText = options.query.trim().slice(0, YANDEX_MAX_QUERY_LENGTH);
  const body: Record<string, unknown> = {
    query: {
      searchType: options.searchType,
      queryText,
      familyMode: "FAMILY_MODE_NONE",
      page: 0,
    },
    sortSpec: {
      sortMode: "SORT_MODE_BY_RELEVANCE",
      sortOrder: "SORT_ORDER_DESC",
    },
    groupSpec: {
      groupMode: "GROUP_MODE_DEEP",
      groupsOnPage: Math.min(100, Math.max(1, Math.floor(options.count))),
      docsInGroup: 1,
    },
    maxPassages: 2,
    l10n: options.localization,
    folderId: options.folderId,
    responseFormat: "FORMAT_XML",
  };
  if (options.searchType === "SEARCH_TYPE_RU") {
    body.region = MOSCOW_REGION_ID;
  }
  if (options.period) {
    body.period = options.period;
  }
  return body;
}

// =============================================================================
// Разбор XML
// =============================================================================

interface ParsedTextNode {
  "#text"?: unknown;
}

interface ParsedDoc {
  "@_url"?: unknown;
  url?: unknown;
  domain?: unknown;
  title?: unknown;
  headline?: unknown;
  passages?: { passage?: unknown };
  modtime?: unknown;
}

interface ParsedGroup {
  doc?: ParsedDoc | ParsedDoc[];
}

interface ParsedGrouping {
  group?: ParsedGroup | ParsedGroup[];
}

interface ParsedResponse {
  error?: unknown;
  results?: { grouping?: ParsedGrouping | ParsedGrouping[] };
  grouping?: ParsedGrouping;
}

interface ParsedXml {
  yandexsearch?: { response?: ParsedResponse };
}

export interface YandexParseResult {
  rows: SearchRow[];
  error?: { code?: string; message: string };
}

function toArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

/** Текст узла: stopNodes отдают сырую строку с <hlword>, иначе объект с #text. */
function textOf(raw: unknown): string {
  if (raw === null || raw === undefined) {
    return "";
  }
  if (typeof raw === "string" || typeof raw === "number") {
    return stripMarkup(raw);
  }
  if (Array.isArray(raw)) {
    return raw.map(textOf).filter(Boolean).join(" ").trim();
  }
  if (typeof raw === "object") {
    return stripMarkup((raw as ParsedTextNode)["#text"]);
  }
  return "";
}

function passagesOf(raw: ParsedDoc["passages"]): string {
  const passage = raw?.passage;
  if (Array.isArray(passage)) {
    return passage.map(textOf).filter(Boolean).join(" … ");
  }
  return textOf(passage);
}

function errorOf(response: ParsedResponse): YandexParseResult["error"] {
  const raw = response.error;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === "string" || typeof raw === "number") {
    return { message: stripMarkup(raw) || "неизвестная ошибка" };
  }
  if (typeof raw === "object") {
    const node = raw as Record<string, unknown>;
    const code = node["@_code"];
    return {
      code: code === undefined || code === null ? undefined : String(code),
      message: stripMarkup(node["#text"]) || "неизвестная ошибка",
    };
  }
  return { message: String(raw) };
}

function docToRow(doc: ParsedDoc): SearchRow | undefined {
  const rawUrl = typeof doc["@_url"] === "string" ? doc["@_url"] : typeof doc.url === "string" ? doc.url : "";
  const url = rawUrl.trim();
  if (!isHttpUrl(url)) {
    return undefined;
  }
  const title = textOf(doc.title) || hostnameOf(url) || url;
  const snippet = passagesOf(doc.passages) || textOf(doc.headline);
  const row: SearchRow = { title, url, snippet };
  const published = toIsoDate(doc.modtime);
  if (published) {
    row.published = published;
  }
  const domain = typeof doc.domain === "string" ? doc.domain.trim() : "";
  const siteName = domain || hostnameOf(url);
  if (siteName) {
    row.siteName = siteName;
  }
  return row;
}

/** Разбирает XML-ответ Search API v2 в строки формата ядра. */
export function parseYandexXml(xml: string): YandexParseResult {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    parseAttributeValue: true,
    parseTagValue: true,
    trimValues: true,
    stopNodes: ["*.title", "*.passage"],
  });

  let parsed: ParsedXml;
  try {
    parsed = parser.parse(xml) as ParsedXml;
  } catch (err) {
    return { rows: [], error: { message: `XML не разобран: ${errorMessage(err)}` } };
  }

  const response = parsed?.yandexsearch?.response;
  if (!response) {
    return { rows: [], error: { message: "в ответе нет yandexsearch.response" } };
  }
  const error = errorOf(response);
  if (error) {
    return { rows: [], error };
  }

  const rawGrouping = response.results?.grouping ?? response.grouping;
  const grouping = Array.isArray(rawGrouping) ? rawGrouping[0] : rawGrouping;
  const rows: SearchRow[] = [];
  for (const group of toArray(grouping?.group)) {
    for (const doc of toArray(group.doc)) {
      const row = docToRow(doc);
      if (row) {
        rows.push(row);
      }
    }
  }
  return { rows };
}

// =============================================================================
// Вызов API
// =============================================================================

export interface YandexEngineOptions {
  apiKey: string;
  folderId: string;
  fetchImpl?: FetchLike;
  logger?: PluginLogger;
  pollInitialDelayMs?: number;
  pollIntervalMs?: number;
  period?: YandexPeriod;
  /** Режим обращения к API; по умолчанию auto. */
  mode?: YandexMode;
  /** Интервал между синхронными запросами каталога, мс; по умолчанию YANDEX_SYNC_MIN_INTERVAL_MS, 0 отключает очередь. */
  syncMinIntervalMs?: number;
  /** Предел ожидания слота в очереди, мс; по умолчанию YANDEX_SYNC_MAX_QUEUE_WAIT_MS. */
  syncMaxQueueWaitMs?: number;
}

interface OperationPayload {
  id?: unknown;
  done?: unknown;
  error?: unknown;
  response?: { rawData?: unknown };
}

/** Ответ синхронного WebSearch.Search: rawData сразу в корне. */
interface SyncPayload {
  rawData?: unknown;
}

function describeOperationError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const node = error as Record<string, unknown>;
    const message = typeof node.message === "string" ? node.message : JSON.stringify(error);
    return node.code === undefined ? message : `${message} (код ${String(node.code)})`;
  }
  return String(error);
}

/** Разбирает base64-XML выдачи; код 15 («ничего не найдено») — пустой список, прочие ошибки — EngineError. */
function rowsFromRawData(rawData: unknown, emptyMessage: string): SearchRow[] {
  if (typeof rawData !== "string" || !rawData) {
    throw new EngineError("yandex", emptyMessage);
  }
  const parsed = parseYandexXml(Buffer.from(rawData, "base64").toString("utf8"));
  if (parsed.error) {
    if (parsed.error.code === YANDEX_NO_RESULTS_ERROR_CODE) {
      return [];
    }
    const code = parsed.error.code ? ` (код ${parsed.error.code})` : "";
    throw new EngineError("yandex", `ошибка поиска${code}: ${parsed.error.message}`);
  }
  return parsed.rows;
}

/**
 * Выполняет поиск в режиме options.mode (по умолчанию auto). Бросает EngineError при любом сбое;
 * внешняя отмена пробрасывается как AbortError.
 */
export async function searchYandex(params: EngineSearchParams, options: YandexEngineOptions): Promise<SearchRow[]> {
  const timeout = withTimeout(params.timeoutMs, params.signal);
  try {
    return await runYandexSearch(params, options, timeout.signal);
  } finally {
    timeout.clear();
  }
}

interface PreparedRequest {
  body: string;
  headers: Record<string, string>;
  authHeader: Record<string, string>;
}

function prepareRequest(params: EngineSearchParams, options: YandexEngineOptions): PreparedRequest {
  const searchType = resolveYandexSearchType(params.country);
  const body = buildYandexRequestBody({
    query: params.query,
    count: params.count,
    folderId: options.folderId,
    searchType,
    localization: resolveYandexLocalization(params.language, searchType),
    period: options.period,
  });
  const authHeader = { Authorization: `Api-Key ${options.apiKey}` };
  return { body: JSON.stringify(body), authHeader, headers: { ...authHeader, "Content-Type": "application/json" } };
}

async function runYandexSearch(params: EngineSearchParams, options: YandexEngineOptions, signal: AbortSignal): Promise<SearchRow[]> {
  const mode = options.mode ?? YANDEX_DEFAULT_MODE;
  const request = prepareRequest(params, options);
  if (mode === "sync") {
    return runSyncSearch(params, options, request, signal);
  }
  try {
    return await runAsyncSearch(params, options, request, signal);
  } catch (err) {
    const status = err instanceof EngineError ? err.status : undefined;
    if (mode !== "auto" || status === undefined || !YANDEX_SYNC_FALLBACK_STATUSES.has(status) || signal.aborted) {
      throw err;
    }
    const logger = options.logger ?? silentLogger;
    logger.warn(`[yandex] searchAsync отвергнут (HTTP ${status}), повтор синхронным /v2/web/search | запрос: «${truncate(params.query, 80)}»`);
    return runSyncSearch(params, options, request, signal);
  }
}

/**
 * Синхронный WebSearch.Search: один POST, rawData в ответе. Перед каждым POST запрос занимает слот в очереди каталога;
 * на HTTP 429 — одна повторная попытка, тоже через очередь.
 */
async function runSyncSearch(
  params: EngineSearchParams,
  options: YandexEngineOptions,
  request: PreparedRequest,
  signal: AbortSignal,
): Promise<SearchRow[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger ?? silentLogger;
  const failure = (err: unknown) => toEngineError("yandex", err, { externalSignal: params.signal, timeoutMs: params.timeoutMs });
  const { syncMinIntervalMs, syncMaxQueueWaitMs } = resolveYandexSyncLimits(options);
  /** Текст первого отказа 429; задан — значит, идёт повторная попытка. */
  let rateLimited: string | undefined;

  try {
    for (;;) {
      if (syncMinIntervalMs > 0) {
        let waitedMs: number;
        try {
          waitedMs = await acquireYandexSyncSlot(options.folderId, {
            minIntervalMs: syncMinIntervalMs,
            maxWaitMs: syncMaxQueueWaitMs,
            signal,
          });
        } catch (err) {
          // Повтору не хватило места в очереди: в ошибке остаётся и сам отказ 429, и причина, по которой повтора не было.
          if (rateLimited !== undefined && err instanceof EngineError) {
            throw new EngineError("yandex", `${rateLimited}; повтор не отправлен: ${err.message}`, { status: 429 });
          }
          throw err;
        }
        if (waitedMs > 0) {
          logger.debug?.(`[yandex] синхронный поиск: ожидание слота ${waitedMs} мс`);
        }
      }
      const response = await fetchImpl(YANDEX_SEARCH_SYNC_URL, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        signal,
      });
      if (!response.ok) {
        const message = `HTTP ${response.status} при синхронном поиске: ${await readResponseText(response)}`;
        if (response.status === 429 && rateLimited === undefined) {
          rateLimited = message;
          logger.debug?.(`[yandex] синхронный поиск: HTTP 429, повтор`);
          continue;
        }
        throw new EngineError("yandex", message, { status: response.status });
      }
      const payload = (await response.json()) as SyncPayload;
      return rowsFromRawData(payload.rawData, "синхронный ответ без rawData");
    }
  } catch (err) {
    throw failure(err);
  }
}

/** Отложенный WebSearch.SearchAsync: запуск операции и опрос до done=true. */
async function runAsyncSearch(
  params: EngineSearchParams,
  options: YandexEngineOptions,
  request: PreparedRequest,
  signal: AbortSignal,
): Promise<SearchRow[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger ?? silentLogger;
  const failure = (err: unknown) => toEngineError("yandex", err, { externalSignal: params.signal, timeoutMs: params.timeoutMs });
  const authHeader = request.authHeader;

  let operationId: string;
  try {
    const response = await fetchImpl(YANDEX_SEARCH_ASYNC_URL, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal,
    });
    if (!response.ok) {
      throw new EngineError("yandex", `HTTP ${response.status} при запуске поиска: ${await readResponseText(response)}`, {
        status: response.status,
      });
    }
    const payload = (await response.json()) as OperationPayload;
    if (typeof payload.id !== "string" || !payload.id) {
      throw new EngineError("yandex", `ответ без id операции: ${truncate(JSON.stringify(payload), 300)}`);
    }
    operationId = payload.id;
  } catch (err) {
    throw failure(err);
  }

  const deadline = Date.now() + params.timeoutMs;
  const pollUrl = `${YANDEX_OPERATIONS_URL}${encodeURIComponent(operationId)}`;
  let delay = options.pollInitialDelayMs ?? YANDEX_POLL_INITIAL_DELAY_MS;
  const interval = options.pollIntervalMs ?? YANDEX_POLL_INTERVAL_MS;

  for (;;) {
    try {
      await sleep(delay, signal);
    } catch (err) {
      throw failure(err);
    }
    delay = interval;
    if (Date.now() >= deadline) {
      throw new EngineError("yandex", `таймаут ${params.timeoutMs} мс: операция ${operationId} не завершилась`);
    }

    let payload: OperationPayload;
    try {
      const response = await fetchImpl(pollUrl, { headers: authHeader, signal });
      if (!response.ok) {
        const detail = await readResponseText(response);
        if (response.status === 429 || response.status >= 500) {
          logger.debug?.(`[yandex] опрос операции ${operationId}: HTTP ${response.status}, повтор`);
          continue;
        }
        throw new EngineError("yandex", `HTTP ${response.status} при опросе операции: ${detail}`, { status: response.status });
      }
      payload = (await response.json()) as OperationPayload;
    } catch (err) {
      if (err instanceof EngineError || signal.aborted) {
        throw failure(err);
      }
      logger.debug?.(`[yandex] опрос операции ${operationId}: ${errorMessage(err)}, повтор`);
      continue;
    }

    if (payload.error !== undefined && payload.error !== null) {
      throw new EngineError("yandex", `операция завершилась ошибкой: ${describeOperationError(payload.error)}`);
    }
    if (!payload.done) {
      continue;
    }
    return rowsFromRawData(payload.response?.rawData, "операция завершена, но rawData пуст");
  }
}
