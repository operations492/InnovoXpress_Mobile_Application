import { useCallback } from 'react';
import { StyleSheet, View } from 'react-native';
import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ScreenHeader } from '@/components/ScreenHeader';
import { ErrorState, LoadingState } from '@/components/States';
import { ChatThread, hidesThread } from '@/components/chat/ChatThread';
import { useClearChatBadge, useOrderChat } from '@/features/chat/queries';
import { color } from '@/theme/tokens';

/**
 * One order's own chat: this driver and everyone at dispatch.
 *
 * Reached from the job, or from the push of a message. It is never on the Chat tab.
 */
export default function OrderChatScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const navigation = useNavigation();

  const { data: chat, error, refetch } = useOrderChat(id);
  const clearBadge = useClearChatBadge(id);

  /*
   * Always to this order's job, for the reason `/chat/[id]` names its destination: a push
   * opens this over whatever was on screen, and that is not where it belongs.
   *
   * Not `dismissTo`: it looks for a job screen by name, and would turn the other job the
   * driver was working on when the push came into this one.
   */
  const goBack = useCallback(() => {
    const { routes, index } = navigation.getState() ?? { routes: [], index: 0 };
    const below = routes[index - 1];
    const params = below?.params as { id?: string } | undefined;
    if (below?.name === 'task/[id]/index' && params?.id === id) router.back();
    else router.replace(`/task/${id}`);
  }, [navigation, router, id]);

  // The server names the thread after the order's main number.
  const title = chat?.name ?? 'Chat';

  if (chat && !hidesThread(error, true)) {
    return (
      <ChatThread
        key={chat.id}
        conversationId={chat.id}
        title={title}
        placeholder="Message dispatch…"
        onBack={goBack}
        onRead={clearBadge}
      />
    );
  }

  return (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <ScreenHeader title={title} onBack={goBack} />
      {error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : (
        <LoadingState label="Opening chat…" />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
});
