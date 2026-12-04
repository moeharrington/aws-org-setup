import { Hash } from '@smithy/hash-node';
import { SignatureV4 } from '@smithy/signature-v4';

const url = new URL(`${process.env.INGRESS_GATEWAY_URL.replace(/\/$/, '')}/${process.env.AGENT_TARGET}/invocations`);
const signer = new SignatureV4({
  service: 'bedrock-agentcore',
  region: process.env.AWS_REGION,
  credentials: async () => ({
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    sessionToken: process.env.AWS_SESSION_TOKEN,
  }),
  sha256: Hash.bind(null, 'sha256'),
});

// Forwards each SNS message to the ingress gateway with the function role and logs the outcome as the result store.
export const handler = async (event) => {
  for (const record of event.Records) {
    const { id, ...payload } = JSON.parse(record.Sns.Message);
    const body = JSON.stringify(payload);
    const signed = await signer.sign({
      method: 'POST',
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      headers: { host: url.hostname, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body,
    });
    const { host: _host, ...headers } = signed.headers;
    const response = await fetch(url, { method: 'POST', headers, body });
    console.log(JSON.stringify({ id, status: response.status, body: await response.text() }));
  }
};
