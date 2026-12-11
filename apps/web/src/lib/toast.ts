'use client';

import { Toast } from '@base-ui/react/toast';
import { useMemo } from 'react';

export type Notify = (title: string, description?: string, tone?: 'ok' | 'err') => void;

/** Shows a toast in the corner. Needs the Toast.Provider from Providers. */
export function useToast(): { notify: Notify } {
  const toasts = Toast.useToastManager();
  return useMemo(() => ({ notify: (title, description, tone = 'ok') => void toasts.add({ title, description, type: tone }) }), [toasts]);
}
