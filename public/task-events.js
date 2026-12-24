export async function syncTaskEvents(state, api, taskId) {
  if (state.taskEventsTaskId !== taskId) {
    state.taskEvents = [];
    state.taskEventsCursor = 0;
    state.taskEventsTaskId = taskId;
  }
  for (let page = 0; page < 5; page += 1) {
    const cursor = state.taskEventsCursor;
    const query = cursor ? "?offset=" + cursor + "&limit=500&fileId=" + encodeURIComponent(state.taskEventsFileId || "") : "";
    const data = await api("/api/tasks/" + encodeURIComponent(taskId) + "/events" + query);
    if (state.taskEventsTaskId !== taskId || state.taskEventsCursor !== cursor) break;
    state.taskEventsFileId = data.fileId;
    if (data.reset || !cursor) {
      state.taskEvents = [];
      state.taskEventsCursor = 0;
    }
    if (Array.isArray(data.events) && data.events.length) {
      state.taskEvents.push(...data.events);
      if (state.taskEvents.length > 2000) {
        state.taskEvents = state.taskEvents.slice(-2000);
      }
    }
    state.taskEventsCursor = Number.isFinite(Number(data.nextOffset))
      ? Number(data.nextOffset)
      : state.taskEventsCursor;
    if (!data.hasMore) break;
  }
  return state.taskEvents.slice(-250);
}
