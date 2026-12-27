// A model that lets Claude Code, Codex or OpenCode run the commands it was started with, one after the other. So a test sees what their
// shells are like, without a sign-in. node test/model.mjs <command>... prints its port, and then a line of JSON with each output.
// What it was asked goes to the file in MODEL_LOG, if there is one. For OpenCode, a command can also be the name of another tool.
import { appendFileSync } from "node:fs";
import http from "node:http";

const commands = process.argv.slice(2);
let said = 0;
const heard = (outputs) => {
  for (; said < outputs.length; said += 1) console.log(JSON.stringify(outputs[said]));
};
const textOf = (value) => (typeof value === "string" ? value : (value ?? []).map(({ text }) => text ?? "").join(""));

const claude = ({ messages = [], tools = [], model }) => {
  const outputs = messages.flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter(({ type }) => type === "tool_result");
  heard(outputs.map(({ content }) => textOf(content)));
  // It also asks for a title and such, without tools.
  const shell = tools.find(({ name }) => name === "Bash" || name === "shell")?.name;
  const command = shell ? commands[outputs.length] : undefined;
  const other = tools.find(({ name }) => name === command)?.name;
  const [content_block, delta, stop_reason] =
    command === undefined
      ? [{ type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn"]
      : [{ type: "tool_use", id: `t${outputs.length}`, name: other ?? shell, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(other ? {} : { command, description: "x" }) }, "tool_use"];
  const usage = { input_tokens: 1, output_tokens: 1 };
  return [
    { type: "message_start", message: { id: `m${outputs.length}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } },
    { type: "content_block_start", index: 0, content_block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
};

const codex = ({ input = [] }) => {
  const outputs = input.filter(({ type }) => type === "function_call_output");
  heard(outputs.map(({ output }) => textOf(output)));
  const [id, command] = [`r${outputs.length}`, commands[outputs.length]];
  const item =
    command === undefined
      ? { type: "message", id: `m${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }
      : { type: "function_call", id: `f${id}`, call_id: `c${id}`, name: "exec_command", arguments: JSON.stringify({ cmd: command, yield_time_ms: 30_000 }), status: "completed" };
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
  return [
    { type: "response.created", response: { id, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item], usage } },
  ];
};

const server = http.createServer((asked, answer) => {
  let body = "";
  asked.on("data", (chunk) => (body += chunk));
  asked.on("end", () => {
    if (process.env.MODEL_LOG) appendFileSync(process.env.MODEL_LOG, `${body}\n`);
    const events = /\/responses/u.test(asked.url) ? codex : /\/messages(?!\/count)/u.test(asked.url) ? claude : undefined;
    answer.writeHead(200, { "content-type": events ? "text/event-stream" : "application/json" });
    answer.end(events ? events(JSON.parse(body)).map((one) => `event: ${one.type}\ndata: ${JSON.stringify(one)}\n\n`).join("") : "{}");
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
