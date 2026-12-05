/**
 * Очередь синхронных запросов к Yandex Search API.
 *
 * Квота `search-api.webSearchRequestsPerSecond` — один синхронный запрос в секунду на каталог. Параллельные поиски
 * (в режиме auto после отказа searchAsync их набегает до десятка в секунду) без очереди получают HTTP 429 все, кроме первого.
 *
 * Шлюз каталога раздаёт слоты в порядке обращения: каждый следующий — не раньше чем через minIntervalMs после
 * предыдущего зарезервированного. Слот занимается сразу, поэтому ожидание известно заранее: если оно больше maxWaitMs,
 * запрос отклоняется без резервирования и без обращения к API.
 */

import { EngineError, abortReason, sleep } from "./util.js";

export interface SyncSlotRequest {
  /** Минимальный интервал между стартами запросов одного каталога, мс. */
  minIntervalMs: number;
  /** Сколько запрос согласен ждать своего слота, мс. */
  maxWaitMs: number;
  /** Отмена или таймаут запроса: прерывает ожидание. */
  signal?: AbortSignal;
}

interface GateState {
  /** Фактический старт последнего запроса, прошедшего шлюз (performance.now(), мс). */
  lastStartAt: number;
  /** Слоты запросов, которые ещё ждут своей очереди, по возрастанию. */
  waiting: number[];
}

/**
 * Состояние лежит в globalThis, а не в переменной модуля: после `openclaw plugins reload` в процессе
 * одновременно работают два поколения модуля, а квота каталога у них общая.
 */
const REGISTRY_KEY = Symbol.for("openclaw-yandex-search.syncGates.v1");

function registry(): Map<string, GateState> {
  const holder = globalThis as unknown as Record<symbol, Map<string, GateState> | undefined>;
  return (holder[REGISTRY_KEY] ??= new Map<string, GateState>());
}

/**
 * Занимает слот синхронного запроса в очереди каталога и ждёт его. Возвращает, сколько миллисекунд пришлось ждать.
 * Бросает EngineError, если ждать дольше maxWaitMs, и причину отмены, если ожидание прервано сигналом.
 */
export async function acquireYandexSyncSlot(folderId: string, request: SyncSlotRequest): Promise<number> {
  const { minIntervalMs, maxWaitMs, signal } = request;
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const gates = registry();
  let state = gates.get(folderId);
  if (!state) {
    state = { lastStartAt: Number.NEGATIVE_INFINITY, waiting: [] };
    gates.set(folderId, state);
  }

  // Часы монотонные: перевод системного времени не должен ни растягивать очередь, ни обнулять её.
  const requestedAt = performance.now();
  const tail = state.waiting.length > 0 ? state.waiting[state.waiting.length - 1] : state.lastStartAt;
  const slotAt = Math.max(requestedAt, tail + minIntervalMs);
  const waitMs = slotAt - requestedAt;
  if (waitMs > maxWaitMs) {
    throw new EngineError(
      "yandex",
      `очередь синхронного поиска переполнена: ждать слота пришлось бы ${Math.ceil(waitMs)} мс при лимите ${maxWaitMs} мс ` +
        `(интервал между запросами ${minIntervalMs} мс); запрос в Яндекс не отправлен`,
    );
  }
  if (waitMs <= 0) {
    state.lastStartAt = requestedAt;
    return 0;
  }

  state.waiting.push(slotAt);
  try {
    // Таймер может сработать чуть раньше срока, а предыдущий запрос — стартовать позже своего слота
    // (занятый цикл событий): досыпаем, пока от его фактического старта не пройдёт интервал.
    for (;;) {
      const restMs = Math.max(slotAt, state.lastStartAt + minIntervalMs) - performance.now();
      if (restMs <= 0) {
        break;
      }
      await sleep(restMs, signal);
    }
  } finally {
    // Отменённый запрос освобождает место: следующие считают очередь уже без него.
    state.waiting.splice(state.waiting.indexOf(slotAt), 1);
  }
  state.lastStartAt = performance.now();
  return Math.round(state.lastStartAt - requestedAt);
}

/** Для тестов: забыть очереди всех каталогов вместе с занятыми слотами. */
export function resetYandexSyncGates(): void {
  registry().clear();
}
