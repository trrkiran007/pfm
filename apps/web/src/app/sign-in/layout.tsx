import type { ReactNode } from 'react';
import { SessionProvider } from '../../lib/session';

/** I5 slice 8 fix (architect m6): this signed-in area brings its own session provider; the root layout has none. */
export default function SessionLayout({ children }: { children: ReactNode }) {
  return <SessionProvider>{children}</SessionProvider>;
}
