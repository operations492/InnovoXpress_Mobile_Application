import { Pressable, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';

import { Card } from '@/components/Card';
import { Icon, type IconName } from '@/components/Icon';
import { Small, Tiny, Title } from '@/components/Text';
import { useNow } from '@/lib/clock';
import { formatHms, formatSeconds, formatStamp } from '@/lib/format';
import { color, font, radius } from '@/theme/tokens';
import { useMyCustomerShifts } from './queries';
import { SentLine, ShiftButtons, WorkedClock } from './ShiftParts';
import { aShift, lately, SHIFT_LABEL, type MyShift } from './shift';

/**
 * The customer's shift at the top of Tasks: the open one, or a small row to ask for one.
 *
 * Draws nothing for a driver without any, which is every driver while no customer pays by the hour.
 */
export function CustomerShiftCard() {
  const router = useRouter();
  const now = useNow();
  const { data: mine } = useMyCustomerShifts();
  if (!mine) return null;

  const { current, customers } = mine;
  const recent = lately(mine, now);
  const canAsk = !current && customers.length > 0;
  if (!current && !canAsk && recent.length === 0) return null;

  const open = (shift: MyShift) =>
    router.push({ pathname: '/shift/[id]', params: { id: shift.id } });

  return (
    <View style={styles.wrap}>
      {current ? (
        <Card style={styles.card}>
          <Pressable
            accessibilityRole="button"
            accessibilityHint="Opens the shift"
            onPress={() => open(current)}
            style={({ pressed }) => [styles.top, pressed ? styles.pressed : null]}
          >
            <View style={styles.text}>
              <Title>
                {current.status === 'ASKED'
                  ? `${current.requestedBy} asks you to work ${aShift(current.client.name)}`
                  : `${current.client.name} shift`}
              </Title>
              <Facts shift={current} />
            </View>
            {current.status === 'RUNNING' ? (
              <WorkedClock shift={current} />
            ) : (
              <Icon name="chevron-right" size={18} color={color.faint} />
            )}
          </Pressable>
          <ShiftButtons
            shift={current}
            onDecline={() =>
              router.push({
                pathname: '/shift/[id]',
                params: { id: current.id, say: 'decline' },
              })
            }
          />
        </Card>
      ) : null}

      {canAsk ? (
        <Row
          icon="plus-circle"
          title={
            customers.length === 1
              ? `Ask for ${aShift(customers[0]!.name)}`
              : 'Ask for a customer shift'
          }
          onPress={() => router.push('/shift/ask')}
        />
      ) : null}

      {recent.map((shift) =>
        shift.status === 'ENDED' ? (
          <Row
            key={shift.id}
            icon="clock"
            title={`${shift.client.name} shift · ${formatHms(shift.paidSeconds ?? 0)}`}
            line={
              shift.unsent
                ? 'Saved on this phone, sends by itself'
                : `Ended ${formatSeconds(shift.endedAt)}. Tap if wrong`
            }
            warn={shift.unsent}
            onPress={() => open(shift)}
          />
        ) : (
          <Row
            key={shift.id}
            icon="x-circle"
            title={`${shift.client.name} shift: ${SHIFT_LABEL[shift.status].toLowerCase()}`}
            line={shift.closeReason ?? 'Tap to see it'}
            onPress={() => open(shift)}
          />
        ),
      )}
    </View>
  );
}

/** Two lines under the name, in every state that has a Start or an End. */
function Facts({ shift }: { shift: MyShift }) {
  const planned = shift.plannedStartAt ? `From ${formatStamp(shift.plannedStartAt)}` : null;
  switch (shift.status) {
    case 'ASKED':
      return (
        <>
          <Small>{planned ?? 'You can start as soon as you accept'}</Small>
          {shift.note ? <Small numberOfLines={2}>{shift.note}</Small> : null}
        </>
      );
    case 'WAITING':
      return <Small>Waiting for dispatch</Small>;
    case 'READY':
      return (
        <>
          <Small>{planned ?? SHIFT_LABEL.READY}</Small>
          <Tiny>Press Start shift when you begin</Tiny>
        </>
      );
    default:
      return (
        <>
          <Small>Started {formatSeconds(shift.startedAt)}</Small>
          <SentLine shift={shift} />
        </>
      );
  }
}

function Row({
  icon,
  title,
  line,
  warn,
  onPress,
}: {
  icon: IconName;
  title: string;
  line?: string;
  warn?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed ? styles.pressed : null]}
    >
      <Icon name={icon} size={16} color={line ? color.muted : color.primary} />
      <View style={styles.text}>
        <Small style={styles.rowTitle} numberOfLines={1}>
          {title}
        </Small>
        {line ? (
          <Tiny style={warn ? styles.warn : null} numberOfLines={1}>
            {line}
          </Tiny>
        ) : null}
      </View>
      <Icon name="chevron-right" size={16} color={color.faint} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 14, paddingTop: 12, gap: 8 },
  card: { padding: 12, gap: 10, borderColor: color.primaryBorder },
  top: { flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: radius.md },
  pressed: { opacity: 0.6 },
  text: { flex: 1, gap: 2 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surface,
  },
  rowTitle: { color: color.ink, fontFamily: font.semibold },
  warn: { color: color.warn, fontFamily: font.semibold },
});
