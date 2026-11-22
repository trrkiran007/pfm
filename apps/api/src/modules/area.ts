/** Area text (validated by the contract as a decimal with at most two places) to integer hundredths. */
export function parseAreaOrThrow(text: string): bigint {
  const [whole = '0', frac = ''] = text.split('.');
  return BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
}
