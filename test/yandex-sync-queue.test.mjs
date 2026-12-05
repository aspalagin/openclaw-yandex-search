import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resetYandexSyncGates } from "../src/rate-limit.ts";
import { resolveYandexSyncLimits, searchYandex } from "../src/yandex.ts";
import {
  YANDEX_ASYNC,
  YANDEX_SYNC,
  collectLogger,
  createFakeFetch,
  fixture,
  jsonResponse,
  textResponse,
  yandexSyncResponse,
} from "./helpers.mjs";

const RATE_LIMITED = '{"code":8,"message":"search-api.webSearchRequestsPerSecond.rate rate quota limit exceed: allowed 1 requests"}';
const xml = fixture("yandex-ok.xml");
const baseParams = { query: "очередь синхронных запросов", count: 10, timeoutMs: 5000 };
const creds = { apiKey: "test-key", folderId: "folder-queue" };
/** Допуск на округление таймеров, мс. */
const SLACK_MS = 5;

// Очередь общая на процесс: каждый тест начинает с пустой.
beforeEach(() => resetYandexSyncGates());

const ok = () => jsonResponse(yandexSyncResponse(xml));
const limited = () => textResponse(RATE_LIMITED, { status: 429 });
const asyncRejected = { match: YANDEX_ASYNC, handle: limited };

/**
 * Поддельный синхронный метод: starts — моменты старта каждого fetch, respond(номер вызова) задаёт ответ.
 * Обработчики из before идут первыми: адрес searchAsync начинается с адреса синхронного метода.
 */
function syncFetch(respond = ok, before = []) {
  const starts = [];
  const fake = createFakeFetch([
    ...before,
    {
      match: YANDEX_SYNC,
      handle: (_url, _init, call) => {
        starts.push(performance.now());
        return respond(call);
      },
    },
  ]);
  return { ...fake, starts };
}

function assertSpaced(starts, intervalMs) {
  for (let i = 1; i < starts.length; i++) {
    const gap = starts[i] - starts[i - 1];
    assert.ok(gap >= intervalMs - SLACK_MS, `между стартами ${i} и ${i + 1} прошло ${gap.toFixed(1)} мс, нужно не меньше ${intervalMs}`);
  }
}

const waitLines = (lines) => lines.debug.filter((line) => /ожидание слота \d+ мс/.test(line));
const retryLines = (lines) => lines.debug.filter((line) => /HTTP 429, повтор/.test(line));
const isOverflow = (err) => err.name === "EngineError" && err.status === undefined && /очередь синхронного поиска переполнена/.test(err.message);

test("resolveYandexSyncLimits: значения по умолчанию, 0 допустим, мусор → по умолчанию", () => {
  assert.deepEqual(resolveYandexSyncLimits(), { syncMinIntervalMs: 1100, syncMaxQueueWaitMs: 15000 });
  assert.deepEqual(resolveYandexSyncLimits({ syncMinIntervalMs: 0, syncMaxQueueWaitMs: 0 }), { syncMinIntervalMs: 0, syncMaxQueueWaitMs: 0 });
  assert.deepEqual(resolveYandexSyncLimits({ syncMinIntervalMs: 1500.9, syncMaxQueueWaitMs: 20000 }), { syncMinIntervalMs: 1500, syncMaxQueueWaitMs: 20000 });
  assert.deepEqual(resolveYandexSyncLimits({ syncMinIntervalMs: -1, syncMaxQueueWaitMs: "15000" }), { syncMinIntervalMs: 1100, syncMaxQueueWaitMs: 15000 });
  assert.deepEqual(resolveYandexSyncLimits({ syncMinIntervalMs: Number.NaN, syncMaxQueueWaitMs: null }), { syncMinIntervalMs: 1100, syncMaxQueueWaitMs: 15000 });
});

test("очередь: 5 параллельных синхронных поисков стартуют не чаще интервала и в порядке обращения, все успешны", async () => {
  const { fetchImpl, calls, starts } = syncFetch();
  const { logger, lines } = collectLogger();
  const options = { ...creds, fetchImpl, logger, mode: "sync", syncMinIntervalMs: 50 };
  const queries = [0, 1, 2, 3, 4].map((i) => `запрос ${i}`);
  const results = await Promise.all(queries.map((query) => searchYandex({ ...baseParams, query }, options)));
  assert.deepEqual(results.map((rows) => rows.length), [2, 2, 2, 2, 2]);
  assert.equal(calls.length, 5);
  assertSpaced(starts, 50);
  assert.ok(starts[4] - starts[0] >= 200 - SLACK_MS);
  assert.deepEqual(calls.map((call) => JSON.parse(call.init.body).query.queryText), queries);
  // Первый слот свободен, остальные четыре запроса ждали.
  assert.equal(waitLines(lines).length, 4);
});

test("очередь: переполнение отклоняет лишние запросы сразу и без fetch", async () => {
  const { fetchImpl, calls, starts } = syncFetch();
  // Ожидания пяти запросов: 0, 50, 100, 150, 150 мс — два последних не укладываются в 120 мс.
  const options = { ...creds, fetchImpl, mode: "sync", syncMinIntervalMs: 50, syncMaxQueueWaitMs: 120 };
  const pending = [0, 1, 2, 3, 4].map(() => searchYandex(baseParams, options));
  const rejected = await Promise.allSettled(pending.slice(3));
  // Отказ приходит раньше, чем дождётся слота второй запрос: к этому моменту ушёл только первый fetch.
  assert.equal(calls.length, 1);
  for (const outcome of rejected) {
    assert.equal(outcome.status, "rejected");
    assert.ok(isOverflow(outcome.reason), outcome.reason?.message);
    assert.match(outcome.reason.message, /при лимите 120 мс \(интервал между запросами 50 мс\); запрос в Яндекс не отправлен/);
  }
  const passed = await Promise.all(pending.slice(0, 3));
  assert.deepEqual(passed.map((rows) => rows.length), [2, 2, 2]);
  assert.equal(calls.length, 3);
  assertSpaced(starts, 50);
});

test("очередь: HTTP 429 → один повтор через очередь, второй ответ успешен", async () => {
  const { fetchImpl, calls, starts } = syncFetch((call) => (call === 1 ? limited() : ok()));
  const { logger, lines } = collectLogger();
  const rows = await searchYandex(baseParams, { ...creds, fetchImpl, logger, mode: "sync", syncMinIntervalMs: 40 });
  assert.equal(rows.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, calls[0].init.body);
  assertSpaced(starts, 40);
  assert.equal(retryLines(lines).length, 1);
  assert.equal(waitLines(lines).length, 1);
});

test("очередь: HTTP 429 дважды → ошибка со статусом 429, ровно два вызова", async () => {
  const { fetchImpl, calls, starts } = syncFetch(limited);
  await assert.rejects(
    searchYandex(baseParams, { ...creds, fetchImpl, mode: "sync", syncMinIntervalMs: 40 }),
    (err) => err.name === "EngineError" && err.status === 429 && /HTTP 429 при синхронном поиске/.test(err.message) && !/повтор не отправлен/.test(err.message),
  );
  assert.equal(calls.length, 2);
  assertSpaced(starts, 40);
});

test("очередь: 429, а повтору нет места — ошибка со статусом 429 и причиной, второй fetch не уходит; прочие статусы без повтора", async () => {
  const full = syncFetch(limited);
  await assert.rejects(
    searchYandex(baseParams, { ...creds, fetchImpl: full.fetchImpl, mode: "sync", syncMinIntervalMs: 60_000, syncMaxQueueWaitMs: 0 }),
    (err) =>
      err.name === "EngineError" &&
      err.status === 429 &&
      /HTTP 429 при синхронном поиске: .*повтор не отправлен: очередь синхронного поиска переполнена/.test(err.message),
  );
  assert.equal(full.calls.length, 1);

  resetYandexSyncGates();
  const broken = syncFetch(() => textResponse("boom", { status: 500 }));
  await assert.rejects(
    searchYandex(baseParams, { ...creds, fetchImpl: broken.fetchImpl, mode: "sync", syncMinIntervalMs: 40 }),
    (err) => err.name === "EngineError" && err.status === 500,
  );
  assert.equal(broken.calls.length, 1);
});

test("очередь: интервал 0 отключает ожидание, повтор после 429 остаётся", async () => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const { fetchImpl, calls } = syncFetch(async () => {
    await held;
    return ok();
  });
  const { logger, lines } = collectLogger();
  const options = { ...creds, fetchImpl, logger, mode: "sync", syncMinIntervalMs: 0, syncMaxQueueWaitMs: 0 };
  const pending = [0, 1, 2, 3, 4].map(() => searchYandex(baseParams, options));
  // Все пять fetch ушли сразу: ни один ответ ещё не пришёл, ни один таймер не сработал.
  assert.equal(calls.length, 5);
  release();
  assert.deepEqual((await Promise.all(pending)).map((rows) => rows.length), [2, 2, 2, 2, 2]);
  assert.deepEqual(lines.debug, []);

  const retried = syncFetch((call) => (call === 1 ? limited() : ok()));
  assert.equal((await searchYandex(baseParams, { ...options, fetchImpl: retried.fetchImpl })).length, 2);
  assert.equal(retried.calls.length, 2);
  assert.deepEqual(lines.debug, ["[yandex] синхронный поиск: HTTP 429, повтор"]);
});

test("очередь: отмена и таймаут во время ожидания слота отклоняют запрос без fetch и освобождают место", async () => {
  const { fetchImpl, calls, starts } = syncFetch();
  const options = { ...creds, fetchImpl, mode: "sync", syncMinIntervalMs: 300, syncMaxQueueWaitMs: 300 };
  assert.equal((await searchYandex(baseParams, options)).length, 2);

  const controller = new AbortController();
  const cancelled = searchYandex({ ...baseParams, signal: controller.signal }, options);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(cancelled, (err) => err.name === "AbortError");

  await assert.rejects(
    searchYandex({ ...baseParams, timeoutMs: 30 }, options),
    (err) => err.name === "EngineError" && /таймаут 30 мс/.test(err.message),
  );
  assert.equal(calls.length, 1);

  // Останься слоты отменённых занятыми, этому запросу пришлось бы ждать дольше 300 мс и он получил бы отказ.
  assert.equal((await searchYandex(baseParams, options)).length, 2);
  assert.equal(calls.length, 2);
  assertSpaced(starts, 300);

  // Уже отменённый запрос слот не занимает вовсе.
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(searchYandex({ ...baseParams, signal: aborted.signal }, options), (err) => err.name === "AbortError");
  assert.equal(calls.length, 2);
});

test("очередь: запасной синхронный запрос из auto тоже идёт через очередь", async () => {
  const { fetchImpl, calls, starts } = syncFetch(ok, [asyncRejected]);
  const { logger, lines } = collectLogger();
  // mode не задан: auto, searchAsync отвергает запуск кодом 429.
  const results = await Promise.all([0, 1, 2].map(() => searchYandex(baseParams, { ...creds, fetchImpl, logger, syncMinIntervalMs: 50 })));
  assert.deepEqual(results.map((rows) => rows.length), [2, 2, 2]);
  assert.equal(calls.filter((call) => call.url === YANDEX_ASYNC).length, 3);
  assert.equal(starts.length, 3);
  assertSpaced(starts, 50);
  assert.equal(lines.warn.length, 3);
  assert.equal(waitLines(lines).length, 2);

  resetYandexSyncGates();
  const tight = syncFetch(ok, [asyncRejected]);
  const settled = await Promise.allSettled(
    [0, 1].map(() => searchYandex(baseParams, { ...creds, fetchImpl: tight.fetchImpl, syncMinIntervalMs: 60_000, syncMaxQueueWaitMs: 0 })),
  );
  assert.deepEqual(settled.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);
  assert.ok(isOverflow(settled.find((outcome) => outcome.status === "rejected").reason));
  assert.equal(tight.calls.filter((call) => call.url === YANDEX_ASYNC).length, 2);
  assert.equal(tight.starts.length, 1);
});

test("очередь: у каждого каталога своя, по умолчанию интервал 1100 мс и ожидание до 15000 мс", async () => {
  const { fetchImpl, starts } = syncFetch();
  const options = { apiKey: "test-key", fetchImpl, mode: "sync", syncMinIntervalMs: 60_000, syncMaxQueueWaitMs: 0 };
  const settled = await Promise.allSettled([
    searchYandex(baseParams, { ...options, folderId: "folder-a" }),
    searchYandex(baseParams, { ...options, folderId: "folder-b" }),
    searchYandex(baseParams, { ...options, folderId: "folder-a" }),
  ]);
  assert.deepEqual(settled.map((outcome) => outcome.status), ["fulfilled", "fulfilled", "rejected"]);
  assert.ok(isOverflow(settled[2].reason));
  assert.equal(starts.length, 2);

  // Без настроек: пятнадцатый запрос подряд ждал бы 15400 мс при лимите 15000 мс. Первые четырнадцать отменяем, чтобы не ждать.
  resetYandexSyncGates();
  const controller = new AbortController();
  const defaults = syncFetch();
  const queued = Array.from({ length: 15 }, () =>
    searchYandex({ ...baseParams, timeoutMs: 30_000, signal: controller.signal }, { ...creds, fetchImpl: defaults.fetchImpl, mode: "sync" }),
  );
  await assert.rejects(queued[14], (err) => isOverflow(err) && /при лимите 15000 мс \(интервал между запросами 1100 мс\)/.test(err.message));
  assert.equal((await queued[0]).length, 2);
  controller.abort();
  const rest = await Promise.allSettled(queued.slice(1, 14));
  assert.deepEqual(rest.map((outcome) => outcome.reason?.name), Array(13).fill("AbortError"));
  assert.equal(defaults.calls.length, 1);
});
