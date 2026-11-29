/** Real core-provider probes. The only tool is an in-memory echo; no shell or files execute. */
import { chat, chatStream } from '../../core/dist/index.js';

const textMarker = 'SHENLAN_OK';
const toolMarker = 'SHENLAN_TOOL_OK';
const echoTool = {
  name: 'compat_echo',
  description: 'Return the supplied value unchanged.',
  parameters: {
    type: 'object',
    properties: { value: { type: 'string', enum: [toolMarker] } },
    required: ['value'],
    additionalProperties: false,
  },
};

async function stream(config, messages, tools) {
  let message;
  let failure;
  let tokens = '';
  await chatStream(config, messages, tools, {
    onToken: token => { tokens += token; },
    onComplete: value => { message = value; },
    onError: error => { failure = error; },
  }, AbortSignal.timeout(30_000));
  if (failure) throw failure;
  if (!message) throw new Error('Stream did not complete');
  return { message, tokens };
}

function assertMarker(message, marker) {
  if (typeof message?.content !== 'string' || message.content.trim() !== marker || message.tool_calls?.length) {
    throw new Error('Missing expected final text');
  }
}

export async function runCheck(config, check) {
  const messages = [{ role: 'user', content: `Reply with exactly ${textMarker} and no other text.` }];
  if (check === 'text') {
    const response = await chat(config, messages);
    assertMarker(response.choices?.[0]?.message, textMarker);
  } else if (check === 'stream') {
    const { message, tokens } = await stream(config, messages);
    assertMarker(message, textMarker);
    if (tokens.trim() !== textMarker) throw new Error('Missing streamed text');
  } else if (check === 'tools') {
    const toolMessages = [{ role: 'user', content: `Call compat_echo exactly once with value "${toolMarker}". After receiving its result, reply with exactly that value and no other text.` }];
    const { message } = await stream(config, toolMessages, [echoTool]);
    const calls = message.tool_calls;
    if (!Array.isArray(calls) || calls.length !== 1) throw new Error('Expected one tool call');
    const call = calls[0];
    if (!call.id || call.type !== 'function' || call.function?.name !== echoTool.name) throw new Error('Unexpected tool call');
    const args = JSON.parse(call.function.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || args.value !== toolMarker) {
      throw new Error('Invalid tool arguments');
    }
    const response = await chat(config, [
      ...toolMessages, message,
      { role: 'tool', tool_call_id: call.id, content: args.value },
    ]);
    assertMarker(response.choices?.[0]?.message, toolMarker);
  } else {
    throw new Error('Unknown compatibility check');
  }
}
