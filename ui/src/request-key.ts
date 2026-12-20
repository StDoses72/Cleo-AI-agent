export function requestKey(threadId: string, requestId: string) {
  return JSON.stringify([threadId, requestId]);
}

/** The conversation an approval was asked from: a Swarm worker's own, or else the one answering it. */
export function approvalOrigin(request: { threadId: string; originThreadId?: string }) {
  return request.originThreadId ?? request.threadId;
}
