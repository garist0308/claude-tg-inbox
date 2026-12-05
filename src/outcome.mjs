// Разбор итога сессии claude -p по протоколу TASK_STATE (см. prompt.mjs).
// Чистые функции.

/**
 * Последняя строка вида "TASK_STATE: ..." в тексте ответа сессии.
 *
 * @param {string} resultText Поле result из --output-format json.
 * @returns {{ state: 'done'|'asking'|'failed'|'new_task'|'unknown', askMessageId?: string, reason?: string }}
 */
export function parseFinalMarker(resultText) {
  const lines = String(resultText ?? '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^TASK_STATE:\s*(\S+)(?:\s+(.*))?$/);
    if (!m) continue;
    const [, state, rest] = m;
    if (state === 'asking') {
      const askMessageId = rest?.trim() ?? '';
      // asking без messageId — не «ждём ответа», а сломанный маркер: реплай
      // сопоставить не с чем (classify ищет задачу по askMessageId), и задача
      // провисела бы до таймаута ожидания. Честнее сразу признать неудачу.
      if (askMessageId === '') return { state: 'failed', reason: 'маркер asking без messageId' };
      return { state: 'asking', askMessageId };
    }
    if (state === 'failed') return { state: 'failed', reason: rest?.trim() ?? '' };
    if (state === 'done') return { state: 'done' };
    if (state === 'new_task') return { state: 'new_task' };
    // Неизвестное слово после TASK_STATE: — не наш маркер, ищем дальше вверх.
  }
  return { state: 'unknown' };
}

/**
 * Итоговое состояние задачи по маркеру и признаку ошибки процесса.
 * new_task сюда не попадает — это решение runner'а (Task 8), не это функции.
 *
 * @param {{ marker: ReturnType<typeof parseFinalMarker>, isError: boolean }} args
 * @returns {'done'|'asking'|'failed'}
 */
export function decideState({ marker, isError }) {
  if (marker.state === 'asking') return 'asking';
  if (marker.state === 'failed') return 'failed';
  // done или unknown: страховка — не навешиваем failed просто за отсутствие
  // маркера, если сам процесс завершился без ошибки.
  return isError ? 'failed' : 'done';
}
