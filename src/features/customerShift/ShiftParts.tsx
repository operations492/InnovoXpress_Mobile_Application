import { useEffect, useState } from 'react';
import { StyleSheet, TextInput, View, type StyleProp, type TextStyle } from 'react-native';

import { acceptCustomerShift, withdrawCustomerShift } from '@/api/endpoints';
import { PrimaryButton, SecondaryButton } from '@/components/Button';
import { Card } from '@/components/Card';
import { showDialog } from '@/components/Dialog';
import { Mono, Tiny } from '@/components/Text';
import { formatHms, formatSeconds } from '@/lib/format';
import { serverTime } from '@/lib/serverClock';
import { color, font } from '@/theme/tokens';
import { useShiftAnswer, useShiftTap } from './queries';
import { workedSeconds, type MyShift } from './shift';

const serverNow = () => Date.parse(serverTime());

/** Hours worked so far. Only this text draws again, once a second. */
export function WorkedClock({ shift, style }: { shift: MyShift; style?: StyleProp<TextStyle> }) {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    // On the whole second, so that none is skipped.
    const timer = setTimeout(() => setNow(serverNow()), 1000 - (now % 1000));
    return () => clearTimeout(timer);
  }, [now]);
  return <Mono style={[styles.clock, style]}>{formatHms(workedSeconds(shift, now))}</Mono>;
}

/** Whether dispatch has the last tap. Always one line, so that sending it moves nothing. */
export function SentLine({ shift }: { shift: MyShift }) {
  return (
    <Tiny style={shift.unsent ? styles.unsent : null}>
      {shift.unsent
        ? 'Saved on this phone, sends by itself'
        : `Dispatch has your ${shift.endedAt ? 'end' : 'start'} time`}
    </Tiny>
  );
}

/** What the driver can do with this shift now. The same on the card and on the shift's own screen. */
export function ShiftButtons({ shift, onDecline }: { shift: MyShift; onDecline: () => void }) {
  const answer = useShiftAnswer();
  const tap = useShiftTap();
  const withdraw = useWithdraw(shift);

  // The time is taken at the press in the question, not at the one that opened it.
  const end = async () => {
    // It comes up where Start was, and a second tap on Start is not an End. Two seconds, because
    // the server drops what is below one from the start.
    if (Math.abs(serverNow() - Date.parse(shift.startedAt!)) < 2000) return;
    if (await confirmEnd(shift)) await tap(shift, 'end');
  };

  switch (shift.status) {
    case 'ASKED':
      return (
        <View style={styles.pair}>
          <PrimaryButton
            label="Accept"
            icon="check"
            loading={answer.isPending}
            onPress={() => answer.mutate(() => acceptCustomerShift(shift.id))}
            style={styles.half}
          />
          <SecondaryButton
            label="Decline"
            tone="danger"
            disabled={answer.isPending}
            onPress={onDecline}
            style={styles.half}
          />
        </View>
      );
    case 'WAITING':
      return (
        <SecondaryButton
          label="Withdraw"
          loading={withdraw.isPending}
          onPress={() => void withdraw.ask()}
        />
      );
    case 'READY':
      return <StartButton onPress={() => void tap(shift, 'start')} />;
    case 'RUNNING':
      return (
        <SecondaryButton
          label="End shift"
          icon="square"
          tone="danger"
          onPress={() => void end()}
          style={styles.end}
        />
      );
    default:
      return null;
  }
}

const NEW_BUTTON_MS = 700;

/**
 * It comes up where Accept was, and a second tap on Accept must not start paid hours. So a press
 * in its first moments does nothing. `abs`: the phone's clock may be set back meanwhile.
 */
function StartButton({ onPress }: { onPress: () => void }) {
  const [shownAt] = useState(Date.now);
  return (
    <PrimaryButton
      label="Start shift"
      icon="play"
      onPress={() => {
        if (Math.abs(Date.now() - shownAt) > NEW_BUTTON_MS) onPress();
      }}
    />
  );
}

async function confirmEnd(shift: MyShift): Promise<boolean> {
  const answer = await showDialog({
    title: `End your ${shift.client.name} shift?`,
    tone: 'warn',
    icon: 'clock',
    message:
      `Started ${formatSeconds(shift.startedAt)}.\n` +
      `${formatHms(workedSeconds(shift, serverNow()))} worked so far. It ends when you press End shift.`,
    actions: [
      { label: 'End shift', style: 'primary', value: 'end' },
      { label: 'Keep working', style: 'cancel' },
    ],
  });
  return answer === 'end';
}

/** Take back a request, or say that an agreed shift cannot be worked after all. */
export function useWithdraw(shift: MyShift) {
  const { isPending, mutate } = useShiftAnswer();
  const ask = async () => {
    const agreed = shift.status === 'READY';
    const answer = await showDialog({
      title: agreed ? `Give up this ${shift.client.name} shift?` : 'Withdraw your request?',
      tone: 'warn',
      message: agreed
        ? 'Dispatch sees that you will not work it. To work after all, ask again.'
        : 'Dispatch no longer has to answer it. You can ask again.',
      actions: [
        { label: agreed ? 'Give it up' : 'Withdraw', style: 'danger', value: 'withdraw' },
        { label: 'Keep it', style: 'cancel' },
      ],
    });
    if (answer === 'withdraw') mutate(() => withdrawCustomerShift(shift.id));
  };
  return { ask, isPending };
}

/** A few words to dispatch, and the button that sends them. They stay when sending fails. */
export function WordsForm({
  label,
  placeholder,
  button,
  atLeast = 0,
  maxLength = 500,
  sending,
  onSend,
  onCancel,
}: {
  label: string;
  placeholder: string;
  button: string;
  /** Letters without which there is nothing to send. */
  atLeast?: number;
  maxLength?: number;
  sending: boolean;
  onSend: (words: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  const words = text.trim();

  return (
    <Card style={styles.form}>
      <Tiny style={styles.label}>{label}</Tiny>
      <TextInput
        accessibilityLabel={label}
        value={text}
        onChangeText={setText}
        placeholder={placeholder}
        placeholderTextColor={color.faint}
        multiline
        maxLength={maxLength}
        editable={!sending}
        style={styles.input}
      />
      <PrimaryButton
        label={button}
        disabled={words.length < atLeast}
        loading={sending}
        onPress={() => onSend(words)}
      />
      <SecondaryButton label="Cancel" disabled={sending} onPress={onCancel} />
    </Card>
  );
}

const styles = StyleSheet.create({
  clock: { fontFamily: font.monoBold, fontSize: 21 },
  unsent: { color: color.warn, fontFamily: font.semibold },

  pair: { flexDirection: 'row', gap: 8 },
  half: { flex: 1, minHeight: 50 },
  // As tall as Start, so that the card keeps its size when one becomes the other.
  end: { minHeight: 52 },

  form: { padding: 14, gap: 10 },
  label: { fontFamily: font.bold, fontSize: 11.5, color: color.primary },
  input: {
    fontFamily: font.regular,
    fontSize: 15.5,
    color: color.ink,
    backgroundColor: color.surfaceSoft,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 11,
    minHeight: 76,
    textAlignVertical: 'top',
  },
});
