/** Internal chat: what the API returns (apps/api/src/chat.ts). */
export type ChatMember = { id: string; name: string; role: "member" | "admin" };
export type ChatConversation = {
  id: string; kind: "direct" | "group"; title: string; members: ChatMember[]; unread: number; lastMessageAt: string | null;
  last: { text: string; deleted: boolean; file: boolean; at: string; mine: boolean } | null;
};
export type ChatAttachment = { id: string; name: string; contentType: string; byteSize: number; scanned: boolean };
export type ChatMessage = {
  id: string; seq: number; conversationId: string; senderId: string; senderName: string; mine: boolean; body: string; deleted: boolean; createdAt: string;
  attachment: ChatAttachment | null; seenBy: number | null; others: number;
};
export type ChatHit = { id: string; conversationId: string; conversation: string; sender: string; text: string; at: string };
export type ChatPerson = { id: string; name: string };

export const EMOJI = ["😀", "👍", "🙏", "✅", "❗", "🎉", "❤️", "📎"] as const;
/** Tell the menu badge to refresh now instead of waiting for its next poll. */
export const chatChanged = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event("gb-chat-changed")); };
