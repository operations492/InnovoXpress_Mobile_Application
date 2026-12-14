/**
 * Phone numbers as the driver's phone needs them.
 *
 * InnovoXpress runs in Canada, so a number written without a country code is a
 * North American one: `905 674 0666`, `(905) 674-0666` and `19056740666` all
 * mean `+19056740666`. Dialling the bare ten digits works at home but not on a
 * roaming or foreign SIM, and some diallers drop the punctuation badly — so
 * every call and text goes out in full international form.
 *
 * Anything that already starts with `+` is trusted as-is (another country), and
 * anything that does not look like a phone number is passed through untouched
 * rather than guessed at.
 */

const DEFAULT_COUNTRY_CODE = '1';

/** `+19056740666` — what goes into a `tel:` or `sms:` link. */
export function toDialable(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return trimmed;

  if (trimmed.startsWith('+')) return `+${digits}`;
  // An international prefix typed the long way: 011 44 20 …
  if (digits.startsWith('011') && digits.length > 10) return `+${digits.slice(3)}`;
  if (digits.length === 10) return `+${DEFAULT_COUNTRY_CODE}${digits}`;
  if (digits.length === 11 && digits.startsWith(DEFAULT_COUNTRY_CODE)) return `+${digits}`;

  // An extension, a short code, a typo: dial exactly what was written.
  return digits;
}

/** `+1 (905) 674-0666` — what the driver reads on screen. */
export function formatPhone(raw: string): string {
  const dialable = toDialable(raw);
  const nanp = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(dialable);
  if (nanp) return `+1 (${nanp[1]}) ${nanp[2]}-${nanp[3]}`;
  return raw.trim();
}
