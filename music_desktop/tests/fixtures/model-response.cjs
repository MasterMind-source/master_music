const { once } = require("node:events");
const { createServer } = require("node:http");

// Start before registering task/directory cleanup. Node runs after hooks in
// registration order and skips the remaining hooks if one throws.
async function listenModel(t, handler) {
  const server = createServer(handler);
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  return `http://127.0.0.1:${server.address().port}/v1`;
}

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

module.exports = { wireText, stream, answer, invokeTool, fault, listenModel };
