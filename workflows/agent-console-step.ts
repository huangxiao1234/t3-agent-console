// Install in the T3 service's workflows directory. Plan data is never executable source.
const { workflow, agent } = T3;
export default workflow("agent-console-step", {
  version: 1,
  payload: Schema.Struct({
    threadId: Schema.String, project: Schema.String, title: Schema.String,
    provider: Schema.String, model: Schema.String, brief: Schema.String,
    timeout: Schema.String,
  }),
  returns: Schema.Struct({ text: Schema.String, threadId: Schema.String }),
}, Effect.fn(function* (p) {
  const target = p.threadId
    ? { thread: { threadId: p.threadId } }
    : { project: p.project, title: p.title,
        ...(p.provider ? { model: { instanceId: p.provider, model: p.model } } : {}) };
  const reply = yield* agent("employee", { ...target, brief: p.brief, timeout: p.timeout });
  return { text: reply.value, threadId: reply.thread.threadId };
}));
