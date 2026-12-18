import type { ChatMessage, MessageAttachment } from '@deskpilot/protocol';

export function attachmentPathKey(attachments?: MessageAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';
  return attachments
    .map((a) => a.path)
    .sort()
    .join('|');
}

export function isEquivalentTurnMessage(
  candidate: ChatMessage,
  incoming: ChatMessage,
  maxDeltaMs = 120_000,
): boolean {
  if (candidate.role !== incoming.role) return false;
  if (candidate.role !== 'user' && candidate.role !== 'assistant') return false;
  const incomingText = incoming.content.trim();
  const incomingAttKey = attachmentPathKey(incoming.attachments);
  if (!incomingText && !incomingAttKey) return false;
  return (
    candidate.content.trim() === incomingText &&
    attachmentPathKey(candidate.attachments) === incomingAttKey &&
    Math.abs(candidate.createdAt - incoming.createdAt) < maxDeltaMs
  );
}

function isOptimisticReplacementPair(candidateId: string, incomingId: string): boolean {
  return (
    (candidateId.startsWith('local-user-') && !incomingId.startsWith('local-user-')) ||
    (candidateId.startsWith('user-') &&
      !incomingId.startsWith('user-') &&
      !incomingId.startsWith('local-user-')) ||
    (candidateId.startsWith('agy-asst-') && !incomingId.startsWith('agy-asst-')) ||
    (candidateId.startsWith('claude-asst-') && !incomingId.startsWith('claude-asst-'))
  );
}

export function upsertChatMessage(list: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  const idx = list.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    const next = [...list];
    next[idx] = incoming;
    return next;
  }

  if (incoming.role === 'user' || incoming.role === 'assistant') {
    for (let i = list.length - 1; i >= Math.max(0, list.length - 12); i--) {
      const candidate = list[i];
      if (
        isOptimisticReplacementPair(candidate.id, incoming.id) &&
        isEquivalentTurnMessage(candidate, incoming)
      ) {
        const next = [...list];
        next[i] = incoming;
        return next;
      }
    }
  }

  return [...list, incoming];
}

const RECENT_LOCAL_USER_GRACE_MS = 15_000;

export function mergeHistoryWithPendingOptimistic(
  incomingHistory: ChatMessage[],
  currentList: ChatMessage[] | undefined,
  pendingMessageIds: Set<string>,
  now = Date.now(),
): ChatMessage[] {
  if (!currentList || currentList.length === 0) {
    return incomingHistory;
  }
  const tailWindow = incomingHistory.slice(-12);
  const missingPending = currentList.filter((msg) => {
    const isProtected =
      pendingMessageIds.has(msg.id) ||
      (msg.id.startsWith('local-user-') &&
        now - msg.createdAt >= -5_000 &&
        now - msg.createdAt < RECENT_LOCAL_USER_GRACE_MS);
    return (
      isProtected &&
      !incomingHistory.some((h) => h.id === msg.id) &&
      !tailWindow.some((h) => isEquivalentTurnMessage(msg, h))
    );
  });
  if (missingPending.length === 0) {
    return incomingHistory;
  }
  return [...incomingHistory, ...missingPending];
}

export function removeChatMessageById(list: ChatMessage[] | undefined, messageId: string): ChatMessage[] | undefined {
  if (!list || list.length === 0) return list;
  const next = list.filter((m) => m.id !== messageId);
  return next.length === list.length ? list : next;
}
