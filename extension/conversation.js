// 会话保存在文章页面中，避免 MV3 后台休眠时丢失。只保留最近几段已校验译文以兼顾术语一致与请求速度。
export const MAX_HISTORY_CHARS = 6000;
export const MAX_HISTORY_TURNS = 4;

export function rememberTurn(turns, id, sourceHtml, translatedHtml) {
  if (typeof sourceHtml !== 'string' || typeof translatedHtml !== 'string') return turns;
  const next = turns.filter(turn => turn.id !== id);
  next.push({ id, user: sourceHtml, assistant: translatedHtml });
  let size = next.reduce((sum, turn) => sum + turn.user.length + turn.assistant.length, 0);
  while (next.length > MAX_HISTORY_TURNS || size > MAX_HISTORY_CHARS) {
    const removed = next.shift();
    size -= removed.user.length + removed.assistant.length;
  }
  return next;
}

export function historyMessages(turns) {
  return turns.flatMap(turn => [
    { role: 'user', content: turn.user },
    { role: 'assistant', content: turn.assistant }
  ]);
}

export function validHistory(history) {
  return Array.isArray(history) && history.length <= MAX_HISTORY_TURNS * 2 && history.length % 2 === 0 &&
    history.every((message, index) => message?.role === (index % 2 ? 'assistant' : 'user') && typeof message.content === 'string') &&
    history.reduce((sum, message) => sum + message.content.length, 0) <= MAX_HISTORY_CHARS;
}
