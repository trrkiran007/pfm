/**
 * I7.md "Privacy and observability" (COM-07): the only form of a destination Communications keeps or shows. An email keeps its
 * first letter, the first letter of its domain and the top-level label (`a•••@e•••.in`); a number keeps its last four digits.
 */
const DOTS = '•••';

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return DOTS;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const labels = domain.split('.');
  const top = labels.length > 1 ? labels[labels.length - 1] : '';
  return `${local[0]}${DOTS}@${domain[0]}${DOTS}${top ? `.${top}` : ''}`;
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 4 ? `••••${digits.slice(-4)}` : '••••';
}
