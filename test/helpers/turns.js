import { ConversationSession } from "../../src/chat/ConversationSession.js";
import { ChatGenerationAbortRegistry } from "../../src/chat/generation/ChatGenerationAbortRegistry.js";

export function testSession(options = {}) {
  return new ConversationSession({
    generationAbortRegistry: new ChatGenerationAbortRegistry(),
    generationLifecycle: { async cancelActiveForChannel() {} },
    ...options,
  });
}
export function issue(session, request) {
  return session.run(session.key(request.channelPort), (scope) =>
    scope.replace(request),
  );
}
export async function begin(
  session,
  channelPort,
  internalChannelId = "internal",
) {
  return (await issue(session, { channelPort, internalChannelId })).turnId;
}
export function enqueue(buffer, input) {
  const session = buffer.conversationSession;
  return session.run(session.key(input.channelPort), (scope) =>
    buffer.add(input, scope),
  );
}
