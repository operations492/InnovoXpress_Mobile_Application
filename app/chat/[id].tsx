import { useCallback } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { ChatThread } from '@/components/chat/ChatThread';
import { useConversations } from '@/features/chat/queries';

/** One thread from the Chat tab. An order's own chat is `/task/[id]/chat`. */
export default function ChatThreadScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const conversationId = id ?? '';
  const router = useRouter();

  /*
   * The thread's title comes from the conversation list rather than a second
   * request: the server already labels a DIRECT thread with the counterpart's
   * name per viewer, and that list is cached from the screen the driver just
   * came from. Falling back to Messages covers a cold deep link, where the
   * list is still in flight.
   */
  const { data: conversations } = useConversations();
  const counterpart = conversations?.data.find((c) => c.id === conversationId)?.name;

  // Undefined until the list resolves, which is why the two fall back separately
  // rather than sharing one string: 'Message Messages…' is worse than neither.
  const title = counterpart ?? 'Messages';
  const placeholder = counterpart ? `Message ${counterpart}…` : 'Type a message…';

  /*
   * Explicit, because the default is wrong here. `ScreenHeader` falls back to
   * `router.replace('/')` when there is no history — and `/` is the Tasks tab,
   * so a driver returning from this screen was thrown out of chat entirely.
   */
  const goBack = useCallback(() => {
    /*
     * `dismissTo`, not `back()`.
     *
     * This route is pushed OUTSIDE the tab group, so popping it returns to the
     * group — and the group restores its default tab, which is Tasks. The driver
     * pressed back on a conversation and landed on their job list.
     *
     * `dismissTo` names the destination instead of trusting whatever is
     * underneath, so back from a thread is always the thread list.
     */
    if (router.canDismiss()) router.dismissTo('/chat');
    else router.replace('/chat');
  }, [router]);

  return (
    <ChatThread
      key={conversationId}
      conversationId={conversationId}
      title={title}
      placeholder={placeholder}
      onBack={goBack}
    />
  );
}
