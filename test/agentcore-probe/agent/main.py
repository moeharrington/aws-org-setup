import json
import os
import time
import urllib.error
import urllib.request

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

REGION = os.environ["AWS_REGION"]
TOOLS_GATEWAY_URL = os.environ["TOOLS_GATEWAY_URL"]
USER_TOOLS_GATEWAY_URL = os.environ["USER_TOOLS_GATEWAY_URL"]
USER_TOKEN_HEADER = os.environ["USER_TOKEN_HEADER"].lower()
MODEL_ID = os.environ["MODEL_ID"]

app = BedrockAgentCoreApp()
session = boto3.Session(region_name=REGION)


class McpClient:
    """Minimal MCP-over-HTTP client: a bearer token if given, else SigV4 with the Runtime role."""

    def __init__(self, url, token=None):
        self.url = url
        self.token = token
        self.session_id = None
        self.request_id = 0
        self.call("initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "agentcore-probe", "version": "1"},
        })
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def call(self, method, params):
        self.request_id += 1
        status, body = self._post({"jsonrpc": "2.0", "id": self.request_id, "method": method, "params": params})
        return {"status": status, "response": body}

    def _post(self, message):
        data = json.dumps(message).encode()
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        else:
            request = AWSRequest(method="POST", url=self.url, data=data, headers=headers)
            SigV4Auth(session.get_credentials().get_frozen_credentials(), "bedrock-agentcore", REGION).add_auth(request)
            headers = dict(request.headers)
        try:
            with urllib.request.urlopen(
                urllib.request.Request(self.url, data=data, headers=headers, method="POST"), timeout=30
            ) as response:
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


def stream(count):
    for index in range(count):
        time.sleep(1)
        yield {"chunk": index, "at": time.time()}


def egress():
    try:
        urllib.request.urlopen("https://checkip.amazonaws.com", timeout=5)
        return {"internet": True}
    except Exception as error:
        return {"internet": False, "error": type(error).__name__}


def converse(prompt, gateway):
    tools = gateway.call("tools/list", {})["response"]["result"]["tools"]
    tool_config = {"tools": [
        {"toolSpec": {"name": t["name"], "description": t.get("description") or t["name"], "inputSchema": {"json": t["inputSchema"]}}}
        for t in tools
    ]}
    bedrock = session.client("bedrock-runtime")
    messages = [{"role": "user", "content": [{"text": prompt}]}]
    calls = []
    for _ in range(5):
        # Greedy decoding: Nova's documented fix for "invalid sequence as part of ToolUse".
        message = bedrock.converse(
            modelId=MODEL_ID, messages=messages, toolConfig=tool_config,
            inferenceConfig={"temperature": 0}, additionalModelRequestFields={"inferenceConfig": {"topK": 1}},
        )["output"]["message"]
        messages.append(message)
        uses = [block["toolUse"] for block in message["content"] if "toolUse" in block]
        if not uses:
            return {"answer": "".join(block.get("text", "") for block in message["content"]), "toolCalls": calls}
        results = []
        for use in uses:
            outcome = gateway.call("tools/call", {"name": use["name"], "arguments": use["input"]})
            calls.append({"name": use["name"], "outcome": outcome})
            failed = "result" not in (outcome["response"] or {}) or outcome["response"]["result"].get("isError")
            results.append({"toolResult": {
                "toolUseId": use["toolUseId"],
                "content": [{"json": outcome}],
                "status": "error" if failed else "success",
            }})
        messages.append({"role": "user", "content": results})
    return {"answer": None, "toolCalls": calls}


@app.entrypoint
def invoke(payload, context):
    headers = {name.lower(): value for name, value in (context.request_headers or {}).items()}
    user_token = headers.get(USER_TOKEN_HEADER)

    # Through the users gateway: the user's tools-audience token. Through the IAM ingress gateway: the Runtime role.
    def tools():
        return McpClient(USER_TOOLS_GATEWAY_URL, user_token) if user_token else McpClient(TOOLS_GATEWAY_URL)

    mode = payload.get("mode", "prompt")
    if mode == "headers":
        return {"headers": sorted(headers), "authorizationScheme": headers.get("authorization", "").split(" ")[0] or None}
    if mode == "list":
        return tools().call("tools/list", {})
    if mode == "tool":
        return tools().call("tools/call", {"name": payload["tool"], "arguments": payload.get("arguments", {})})
    if mode == "stream":
        return stream(int(payload.get("count", 3)))
    if mode == "egress":
        return egress()
    if mode == "echo":
        return {"completion": payload.get("text", "")}
    return converse(payload["prompt"], tools())


if __name__ == "__main__":
    app.run()
