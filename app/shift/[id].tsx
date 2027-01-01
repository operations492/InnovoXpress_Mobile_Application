import { useEffect, useRef, useState } from 'react';
import { Keyboard, KeyboardAvoidingView, ScrollView, StyleSheet } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { declineCustomerShift, reportCustomerShift } from '@/api/endpoints';
import { SecondaryButton } from '@/components/Button';
import { Card } from '@/components/Card';
import { DetailRow } from '@/components/DetailRow';
import { ScreenHeader } from '@/components/ScreenHeader';
import { EmptyState, ErrorState, LoadingState } from '@/components/States';
import { Mono, SectionLabel } from '@/components/Text';
import { useMyCustomerShifts, useShiftAnswer } from '@/features/customerShift/queries';
import {
  SentLine,
  ShiftButtons,
  useWithdraw,
  WordsForm,
  WorkedClock,
} from '@/features/customerShift/ShiftParts';
import { allShifts, SHIFT_LABEL, type MyShift } from '@/features/customerShift/shift';
import { formatHms, formatSeconds, formatStamp } from '@/lib/format';
import { color, font } from '@/theme/tokens';

/** One shift at a customer who pays by the hour, opened from Tasks or from its push. */
export default function CustomerShiftScreen() {
  const insets = useSafeAreaInsets();
  const { id, say } = useLocalSearchParams<{ id: string; say?: string }>();
  const { data: mine, isLoading, isError, error, refetch } = useMyCustomerShifts();
  const shift = mine ? allShifts(mine).find((s) => s.id === id) : undefined;

  // A tapped push can be here before the answer that has its shift: ask once more before saying
  // that it is gone. Not after an error, or a phone without signal would keep asking.
  const unknown = !isLoading && !isError && !shift;
  const [checkedId, setCheckedId] = useState<string | null>(null);
  useEffect(() => {
    if (!unknown || !id) return;
    let live = true;
    void refetch().finally(() => {
      if (live) setCheckedId(id);
    });
    return () => {
      live = false;
    };
  }, [unknown, id, refetch]);

  return (
    // `padding` on Android too, as on the sign-in screen.
    <KeyboardAvoidingView style={[styles.screen, { paddingTop: insets.top }]} behavior="padding">
      <ScreenHeader title={shift ? `${shift.client.name} shift` : 'Customer shift'} />
      {shift ? (
        <Shift key={shift.id} shift={shift} declining={say === 'decline'} />
      ) : isLoading || (unknown && checkedId !== id) ? (
        <LoadingState label="Loading your shift…" />
      ) : isError ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : (
        <EmptyState
          icon="clock"
          title="This shift is no longer on your phone"
          message="Shifts stay here for two weeks. Ask dispatch about an older one."
        />
      )}
    </KeyboardAvoidingView>
  );
}

function Shift({ shift, declining }: { shift: MyShift; declining: boolean }) {
  const insets = useSafeAreaInsets();
  const scrollRef = useRef<ScrollView>(null);
  const answer = useShiftAnswer();
  const withdraw = useWithdraw(shift);
  const [form, setForm] = useState<'decline' | 'report' | null>(declining ? 'decline' : null);
  const close = () => setForm(null);
  const facts = factsOf(shift);

  // The report form is the last thing on the screen: bring its button up with the keyboard.
  useEffect(() => {
    if (form !== 'report') return;
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      scrollRef.current?.scrollToEnd({ animated: true });
    });
    return () => sub.remove();
  }, [form]);

  return (
    <ScrollView
      ref={scrollRef}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
      keyboardShouldPersistTaps="handled"
    >
      <Card style={styles.top}>
        <SectionLabel>{SHIFT_LABEL[shift.status]}</SectionLabel>
        {shift.status === 'RUNNING' ? (
          <WorkedClock shift={shift} style={styles.hours} />
        ) : shift.paidSeconds !== null ? (
          <Mono style={styles.hours}>{formatHms(shift.paidSeconds)}</Mono>
        ) : null}
        {shift.status === 'RUNNING' || shift.status === 'ENDED' ? <SentLine shift={shift} /> : null}
      </Card>

      {form === 'decline' && shift.status === 'ASKED' ? (
        <WordsForm
          label="Why can you not work it? You may leave this empty."
          placeholder="For example: I am off that day"
          button="Decline shift"
          sending={answer.isPending}
          onSend={(reason) =>
            answer.mutate(() => declineCustomerShift(shift.id, reason), { onSuccess: close })
          }
          onCancel={close}
        />
      ) : (
        <ShiftButtons shift={shift} onDecline={() => setForm('decline')} />
      )}
      {shift.status === 'READY' ? (
        <SecondaryButton
          label="I cannot work this shift"
          loading={withdraw.isPending}
          onPress={() => void withdraw.ask()}
        />
      ) : null}

      <Card>
        {facts.map((fact, i) => (
          <DetailRow key={fact.label} {...fact} last={i === facts.length - 1} />
        ))}
      </Card>

      {form === 'report' ? (
        <WordsForm
          label="What is wrong?"
          placeholder="For example: I pressed End too early, I worked until 5:30 PM"
          button="Send to dispatch"
          atLeast={3}
          maxLength={1000}
          sending={answer.isPending}
          onSend={(text) =>
            answer.mutate(() => reportCustomerShift(shift.id, text), { onSuccess: close })
          }
          onCancel={close}
        />
      ) : (
        <SecondaryButton
          label="Report a problem"
          icon="alert-circle"
          onPress={() => setForm('report')}
        />
      )}
    </ScrollView>
  );
}

type Fact = Pick<React.ComponentProps<typeof DetailRow>, 'icon' | 'value' | 'sub'> & {
  label: string;
};

/** Everything the phone knows about it. Long words go in `sub`, which is never cut off. */
function factsOf(s: MyShift): Fact[] {
  const facts: Fact[] = [];
  const open = s.status === 'ASKED' || s.status === 'WAITING' || s.status === 'READY';

  if (s.origin === 'DRIVER') {
    facts.push({ icon: 'user', label: 'You asked for it', value: formatStamp(s.requestedAt) });
  } else {
    facts.push({
      icon: 'user',
      label: s.origin === 'MANUAL' ? 'Added by dispatch' : 'Asked by',
      value: s.requestedBy,
      sub: formatStamp(s.requestedAt),
    });
  }
  if (s.origin === 'DRIVER' && s.approvedBy) {
    facts.push({ icon: 'check', label: 'Approved by', value: s.approvedBy });
  }
  if (s.plannedStartAt) {
    facts.push({ icon: 'calendar', label: 'Agreed start', value: formatStamp(s.plannedStartAt) });
  }
  if (open && s.expiresAt) {
    facts.push({ icon: 'clock', label: 'Open until', value: formatStamp(s.expiresAt) });
  }
  if (s.startedAt) {
    facts.push({ icon: 'play', label: 'Started', value: formatSeconds(s.startedAt) });
  }
  if (s.endedAt) {
    facts.push({ icon: 'square', label: 'Ended', value: formatSeconds(s.endedAt) });
  }
  if (s.breakSeconds > 0) {
    facts.push({
      icon: 'coffee',
      label: 'Break',
      value: formatHms(s.breakSeconds),
      sub: 'Already taken off the hours above',
    });
  }
  if (s.note) facts.push({ icon: 'file-text', label: 'Note', sub: s.note });
  if (s.correction) {
    facts.push({
      icon: 'edit-3',
      label: 'Times corrected by',
      value: s.correction.by ?? 'Dispatch',
      sub: s.correction.reason ?? undefined,
    });
  }
  if (s.closedBy) {
    facts.push({
      icon: 'x-circle',
      label: `${SHIFT_LABEL[s.status]} by`,
      value: s.closedBy,
      sub: s.closeReason ?? undefined,
    });
  }
  if (s.issue?.text) {
    facts.push({ icon: 'alert-circle', label: 'You reported', sub: s.issue.text });
    facts.push(
      s.issue.resolved
        ? {
            icon: 'check-circle',
            label: 'Answer from dispatch',
            sub: s.issue.answer ?? 'Dispatch looked at it.',
          }
        : { icon: 'clock', label: 'Answer from dispatch', value: 'Not yet' },
    );
  } else if (s.issue && !s.issue.resolved) {
    facts.push({ icon: 'search', label: 'Times', value: 'Dispatch is checking them' });
  }
  return facts;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  content: { padding: 14, gap: 12 },
  top: { padding: 16, gap: 4, alignItems: 'center' },
  hours: { fontFamily: font.monoBold, fontSize: 38 },
});
