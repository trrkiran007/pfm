import { ApiStatus } from './api-status';

// I0 shell. Strings are inline until the i18n setup lands with the first real screens (NFR-15, I1).
export default function HomePage() {
  return (
    <main className="mx-auto flex max-w-xl flex-col gap-6 px-6 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">PropSquare</h1>
      <p className="text-slate-600 dark:text-slate-400">
        Foundation build (I0). Sign-in and property screens arrive in I1.
      </p>
      <ApiStatus />
    </main>
  );
}
