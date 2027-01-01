import { useState } from 'react';
import { KeyboardAvoidingView, ScrollView, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { askForCustomerShift } from '@/api/endpoints';
import { Card } from '@/components/Card';
import { DetailRow } from '@/components/DetailRow';
import { ScreenHeader } from '@/components/ScreenHeader';
import { SectionLabel, Small } from '@/components/Text';
import { useMyCustomerShifts, useShiftAnswer } from '@/features/customerShift/queries';
import { WordsForm } from '@/features/customerShift/ShiftParts';
import { color } from '@/theme/tokens';

/** Ask dispatch for a shift at a customer who pays by the hour. It starts only once approved. */
export default function AskForShiftScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { data: mine } = useMyCustomerShifts();
  const answer = useShiftAnswer();
  const [chosenId, setChosenId] = useState<string | null>(null);

  const customers = mine?.customers ?? [];
  const only = customers.length === 1 ? customers[0] : undefined;
  const chosen = only ?? customers.find((c) => c.id === chosenId);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  return (
    // `padding` on Android too, as on the sign-in screen.
    <KeyboardAvoidingView style={[styles.screen, { paddingTop: insets.top }]} behavior="padding">
      <ScreenHeader title={only ? `Ask for ${only.name}` : 'Ask for a customer shift'} />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        {only ? null : (
          <>
            <SectionLabel>Which customer?</SectionLabel>
            <Card>
              {customers.map((c, i) => (
                <DetailRow
                  key={c.id}
                  icon={c.id === chosenId ? 'check-circle' : 'circle'}
                  value={c.name}
                  accent={c.id === chosenId}
                  onPress={() => setChosenId(c.id)}
                  last={i === customers.length - 1}
                />
              ))}
            </Card>
          </>
        )}

        {chosen ? (
          <>
            <Small>
              Dispatch has to approve your {chosen.name} shift before you can start it. You get a
              message when they have.
            </Small>
            <WordsForm
              label="Note for dispatch. You may leave this empty."
              placeholder="For example: from 9 AM today"
              button="Ask dispatch"
              sending={answer.isPending}
              onSend={(note) =>
                answer.mutate(() => askForCustomerShift(chosen.id, note), { onSuccess: back })
              }
              onCancel={back}
            />
          </>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  content: { padding: 14, gap: 12 },
});
