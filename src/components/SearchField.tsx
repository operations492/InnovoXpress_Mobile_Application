import { useRef } from 'react';
import { Keyboard, Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { color, font, radius } from '@/theme/tokens';
import { Icon } from './Icon';

/**
 * The run's search box, sized to live in the top bar.
 *
 * The bar now carries the company logo, so the field is no longer always on
 * screen: a search button opens it, and `autoFocus` puts the caret in it at
 * once so that extra tap is the only cost — the keyboard is already up.
 *
 * Height is FIXED rather than derived from the font, so the bar cannot change
 * height when the field gains or loses its clear button. A bar that resizes
 * pushes the whole list down and back, which is the jiggle this screen was
 * reported for.
 */
export function SearchField({
  value,
  onChange,
  placeholder = 'Search',
  accessibilityLabel,
  autoFocus = false,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  accessibilityLabel?: string;
  /** True when the field appears because the driver asked to search. */
  autoFocus?: boolean;
}) {
  const input = useRef<TextInput>(null);

  return (
    <View style={styles.wrap}>
      <Icon name="search" size={15} color={color.muted} />

      <TextInput
        ref={input}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={color.faint}
        accessibilityLabel={accessibilityLabel ?? placeholder}
        style={styles.input}
        /*
         * Order numbers and addresses, not prose. Autocorrect would "fix"
         * `IX-1182` and capitalisation would fight a lowercase search, so both
         * are off — and `search` on the return key dismisses the keyboard
         * instead of inserting a newline.
         */
        autoCorrect={false}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        returnKeyType="search"
        onSubmitEditing={() => Keyboard.dismiss()}
        /*
         * iOS draws its own clear button inside the field; Android draws
         * nothing, so the Pressable below covers it. Declaring the native one
         * on iOS AND rendering ours would show two.
         */
        clearButtonMode={Platform.OS === 'ios' ? 'while-editing' : 'never'}
        // Only when opened from the search button — that tap IS the request
        // to type, so making the driver tap the field again would be a second ask.
        autoFocus={autoFocus}
      />

      {/*
        Android's clear button. Hit slop rather than padding: the target needs
        to be thumb-sized without the icon growing or shifting the row.
      */}
      {Platform.OS !== 'ios' && value.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          onPress={() => {
            onChange('');
            // Keep the keyboard up: clearing is almost always the start of a
            // different search, not the end of searching.
            input.current?.focus();
          }}
          hitSlop={10}
          style={({ pressed }) => (pressed ? styles.clearPressed : null)}
        >
          <Icon name="x" size={15} color={color.muted} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    // Fixed, so the bar's height never depends on the field's contents.
    height: 40,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    backgroundColor: color.surfaceSoft,
    borderWidth: 1,
    borderColor: color.line,
  },
  input: {
    flex: 1,
    // No vertical padding: the fixed-height parent centres it, and padding on
    // Android would push the text off centre.
    paddingVertical: 0,
    fontFamily: font.medium,
    fontSize: 14.5,
    color: color.ink,
  },
  clearPressed: { opacity: 0.6 },
});
