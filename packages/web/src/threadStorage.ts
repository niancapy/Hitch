function nodeComponent(part: string) {
  if (!part.startsWith("~")) return part;
  const hex = part.slice(1);
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return undefined;
  try {
    return decodeURIComponent(hex.replace(/../g, "%$&"));
  } catch {
    return undefined;
  }
}

// mesh/chat.rs encodes storage ownership in mounted IDs. Handoff can change the executor without moving history.
export function threadStorageNodeId(threadId: string, localNodeId: string | null | undefined, originNodeId: string) {
  if (!localNodeId) return originNodeId;
  if (!threadId.startsWith("chat_")) return localNodeId;
  const [, controller, owner] = threadId.split("_", 3);
  if (!controller || !owner || nodeComponent(controller) !== localNodeId) return localNodeId;
  return nodeComponent(owner) || localNodeId;
}
