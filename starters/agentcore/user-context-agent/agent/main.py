import json
import os
import urllib.error
import urllib.request

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp

REGION = os.environ["AWS_REGION"]
USER_TOOLS_GATEWAY_URL = os.environ["USER_TOOLS_GATEWAY_URL"]
USER_TOKEN_HEADER = os.environ["USER_TOKEN_HEADER"].lower()
MODEL_ID = os.environ["MODEL_ID"]

app = BedrockAgentCoreApp()
bedrock = boto3.client("bedrock-runtime", region_name=REGION)


class McpClient:
    """Minimal MCP-over-HTTP client with the user's tools-audience bearer token."""

    def __init__(self, url, token):
        self.url = url
        self.token = token
        self.session_id = None
        self.request_id = 0
        self.call("initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "user-context-agent", "version": "1"},
        })
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def call(self, method, params):
        self.request_id += 1
        status, body = self._post({"jsonrpc": "2.0", "id": self.request_id, "method": method, "params": params})
        return {"status": status, "response": body}

    def _post(self, message):
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {self.token}",
        }
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        request = urllib.request.Request(self.url, data=json.dumps(message).encode(), headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                self.session_id = response.headers.get("Mcp-Session-Id") or self.session_id
                return response.status, _parse(response.headers.get("Content-Type", ""), response.read().decode())
        except urllib.error.HTTPError as error:
            return error.code, _parse(error.headers.get("Content-Type", ""), error.read().decode())


def _parse(content_type, text):
    if not text:
        return None
    if "text/event-stream" in content_type:
        events = [json.loads(line[5:]) for line in text.splitlines() if line.startswith("data:")]
        return events[-1] if events else None
    try:
        return json.loads(text)
    except ValueError:
        return text


def converse(prompt, tools):
    specs = tools.call("tools/list", {})["response"]["result"]["tools"]
    tool_config = {"tools": [
        {"toolSpec": {"name": t["name"], "description": t.get("description") or t["name"], "inputSchema": {"json": t["inputSchema"]}}}
        for t in specs
    ]}
    messages = [{"role": "user", "content": [{"text": prompt}]}]
    for _ in range(5):
        # Greedy decoding avoids Nova's "invalid sequence as part of ToolUse".
        message = bedrock.converse(
            modelId=MODEL_ID, messages=messages, toolConfig=tool_config,
            inferenceConfig={"temperature": 0}, additionalModelRequestFields={"inferenceConfig": {"topK": 1}},
        )["output"]["message"]
        messages.append(message)
        uses = [block["toolUse"] for block in message["content"] if "toolUse" in block]
        if not uses:
            return {"answer": "".join(block.get("text", "") for block in message["content"])}
        results = []
        for use in uses:
            outcome = tools.call("tools/call", {"name": use["name"], "arguments": use["input"]})
            failed = "result" not in (outcome["response"] or {}) or outcome["response"]["result"].get("isError")
            results.append({"toolResult": {
                "toolUseId": use["toolUseId"],
                "content": [{"json": outcome}],
                "status": "error" if failed else "success",
            }})
        messages.append({"role": "user", "content": results})
    return {"answer": None}


@app.entrypoint
def invoke(payload, context):
    # Set by the users-gateway interceptor; the user's identity reaches the tools only through this token.
    headers = {name.lower(): value for name, value in (context.request_headers or {}).items()}
    token = headers.get(USER_TOKEN_HEADER)
    if not token:
        return {"error": "no user context"}
    tools = McpClient(USER_TOOLS_GATEWAY_URL, token)
    if "tool" in payload:
        return tools.call("tools/call", {"name": payload["tool"], "arguments": payload.get("arguments", {})})
    return converse(payload["prompt"], tools)


if __name__ == "__main__":
    app.run()
