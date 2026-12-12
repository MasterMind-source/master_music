function stream(res) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  return {
    chunk(delta, stop = null, usage) {
      res.write(
        "data: " +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: stop }],
            ...(usage ? { usage } : {}),
          }) +
          "\n\n",
      );
    },
    finish() {
      res.end("data: [DONE]\n\n");
    },
  };
}
function answer(res, content, usage) {
  const out = stream(res);
  out.chunk({ role: "assistant", content }, "stop", usage);
  out.finish();
}
function invokeTool(res, id, name, args, usage) {
  const out = stream(res);
  out.chunk({
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  out.chunk({}, "tool_calls", usage);
  out.finish();
}
function fault(res, status, error, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ error }));
}

const wireText = message => typeof message.content === "string"
  ? message.content
  : (message.content?.map(part => part.text ?? "").join("") ?? "");

module.exports = { wireText, stream, answer, invokeTool, fault };
