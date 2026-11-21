/** Calendar date (YYYY-MM-DD) of an instant, used as the "today" of occupancy checks (UTC day). */
export const residencyToday = (now: Date): string => now.toISOString().slice(0, 10);
