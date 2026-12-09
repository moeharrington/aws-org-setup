import json
import os
import urllib.error
import urllib.request

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

REGION = os.environ["AWS_REGION"]
TOOLS_GATEWAY_URL = os.environ["TOOLS_GATEWAY_URL"]
MODEL_ID = os.environ["MODEL_ID"]
SYSTEM = (
    "You handle customer refund requests that require human approval. "
    "Call proposals___propose_refund with orderId, amountCents, and reason to create a pending request, "
    "then reply with the requestId and state that a human approver must approve it before execution."
)

app = BedrockAgentCoreApp()
session = boto3.Session(region_name=REGION)
bedrock = session.client("bedrock-runtime")


class McpClient:
    """Minimal MCP-over-HTTP client signed with the Runtime role (SigV4)."""

    def __init__(self, url):
        self.url = url
        self.session_id = None
        self.request_id = 0
        self.call("initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "approval-agent", "version": "1"},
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
        signed = AWSRequest(method="POST", url=self.url, data=data, headers=headers)
        SigV4Auth(session.get_credentials().get_frozen_credentials(), "bedrock-agentcore", REGION).add_auth(signed)
        request = urllib.request.Request(self.url, data=data, headers=dict(signed.headers), method="POST")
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
    calls = []
    proposals = []
    for _ in range(5):
        message = bedrock.converse(
            modelId=MODEL_ID, system=[{"text": SYSTEM}], messages=messages, toolConfig=tool_config,
            inferenceConfig={"temperature": 0}, additionalModelRequestFields={"inferenceConfig": {"topK": 1}},
        )["output"]["message"]
        messages.append(message)
        uses = [block["toolUse"] for block in message["content"] if "toolUse" in block]
        if not uses:
            return {"answer": "".join(block.get("text", "") for block in message["content"]), "toolCalls": calls, "proposals": proposals}
        results = []
        for use in uses:
            outcome = tools.call("tools/call", {"name": use["name"], "arguments": use["input"]})
            calls.append(use["name"])
            res_body = (outcome.get("response") or {}).get("result") or {}
            failed = not res_body or res_body.get("isError")
            if not failed and res_body.get("content"):
                try:
                    proposals.append(json.loads(res_body["content"][0]["text"]))
                except Exception:
                    pass
            results.append({"toolResult": {
                "toolUseId": use["toolUseId"],
                "content": [{"json": outcome}],
                "status": "error" if failed else "success",
            }})
        messages.append({"role": "user", "content": results})
    return {"answer": None, "toolCalls": calls, "proposals": proposals}


@app.entrypoint
def invoke(payload, context):
    tools = McpClient(TOOLS_GATEWAY_URL)
    if "tool" in payload:
        return tools.call("tools/call", {"name": payload["tool"], "arguments": payload.get("arguments", {})})
    return converse(payload["prompt"], tools)


if __name__ == "__main__":
    app.run()
