'use client';

import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from 'react';
import { useId } from 'react';

/** Minimal accessible primitives (labels bound to inputs, visible focus, live status). */
export function Field({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  const id = useId();
  return (
    <label htmlFor={id} className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <input
        id={id}
        className="rounded-md border border-slate-300 px-3 py-2 text-base focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600 focus-within:outline focus-within:outline-2 focus-within:outline-teal-600 focus-within:ring-2 focus-within:ring-teal-600 dark:border-slate-700 dark:bg-slate-900"
        {...props}
      />
    </label>
  );
}

export function Select({
  label,
  children,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <label htmlFor={id} className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <select
        id={id}
        className="rounded-md border border-slate-300 px-3 py-2 text-base focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600 focus-within:outline focus-within:outline-2 focus-within:outline-teal-600 focus-within:ring-2 focus-within:ring-teal-600 dark:border-slate-700 dark:bg-slate-900"
        {...props}
      >
        {children}
      </select>
    </label>
  );
}

export function Button({
  variant = 'primary',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' }) {
  const styles = {
    primary: 'bg-teal-700 text-white hover:bg-teal-800',
    secondary: 'border border-slate-300 hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800',
    danger: 'bg-red-700 text-white hover:bg-red-800',
  }[variant];
  return (
    <button
      className={`rounded-md px-4 py-2 text-sm font-medium focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600 disabled:opacity-50 ${styles}`}
      {...props}
    />
  );
}

export function Notice({ kind, children }: { kind: 'error' | 'info'; children: ReactNode }) {
  return (
    <p
      role={kind === 'error' ? 'alert' : 'status'}
      className={`rounded-md px-3 py-2 text-sm ${kind === 'error' ? 'bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200' : 'bg-teal-50 text-teal-900 dark:bg-teal-950 dark:text-teal-100'}`}
    >
      {children}
    </p>
  );
}

export function Card({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-200 p-4 dark:border-slate-800" aria-label={title}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
